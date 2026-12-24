export interface ClientSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
}

export type SocketFactory = (url: string) => ClientSocket;

export interface CentrifugoHandlers {
  onState(type: string, payload: Record<string, unknown>): void;
  onSource(type: string, payload: Record<string, unknown>): void;
  onAuthError(): void;
  onConnectFailed(): void;
  onRefused(): void;
  onConnected?: () => void;
  onReconnect(): void;
}

export interface CentrifugoDeps {
  handlers: CentrifugoHandlers;
  makeSocket?: SocketFactory;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  random?: () => number;
  now?: () => number;
}

export interface CentrifugoClient {
  readonly connected: boolean;
  readonly streamToken: string;
  connect(url: string, streamToken: string, sourceToken: string): void;
  setStreamToken(token: string): void;
  close(): void;
}

export const WS_CONNECT_TIMEOUT_MS = 5_000;
export const WS_PONG_TIMEOUT_MS = 5_000;
export const WS_IDLE_TIMEOUT_MS = 60_000;
export const RECONNECT_RESYNC_JITTER_MS = 30_000;
export const RECONNECT_FAIL_LIMIT = 3;
export const RECONNECT_WINDOW_MS = 30_000;
export const BACKOFF_START_MS = 1000;
export const BACKOFF_MAX_MS = 60_000;

export const REFUSED_CODE = 4501;
export const ORIGIN_REFUSED_CODE = 4403;

export function isAuthErrorCode(code: number): boolean {
  return (
    code === 101 ||
    code === 109 ||
    code === 110 ||
    code === 3500 ||
    code === 4401
  );
}

export function isReconnectCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1015) ||
    (code >= 3000 && code <= 3499) ||
    (code >= 4000 && code <= 4499)
  );
}

function obj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The stream token is a JWT whose iat (whole seconds, server clock) bounds how old a replayed state may be.
function tokenIat(token: string): number | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims: unknown = JSON.parse(
      atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)),
    );
    if (
      obj(claims) &&
      typeof claims.iat === 'number' &&
      Number.isFinite(claims.iat)
    ) {
      return claims.iat;
    }
  } catch {
    // unreadable token: no replay
  }
  return null;
}

function parseReason(reason?: string): boolean | undefined {
  if (typeof reason !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(reason);
    if (obj(parsed) && typeof parsed.reconnect === 'boolean') {
      return parsed.reconnect;
    }
  } catch {
    // not JSON advice
  }
  return undefined;
}

export function createCentrifugoClient(deps: CentrifugoDeps): CentrifugoClient {
  const makeSocket =
    deps.makeSocket ??
    ((url: string) => new WebSocket(url) as unknown as ClientSocket);
  const setT =
    deps.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearT =
    deps.clearTimer ??
    ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const random = deps.random ?? (() => Math.random());
  const now = deps.now ?? (() => Date.now());
  const handlers = deps.handlers;

  let url = '';
  let sock: ClientSocket | null = null;
  let stopped = false;
  let connected = false;
  let reconnectMode = false;
  let attempt = 0;
  let failStreak = 0;
  let reconnectStartedAt = 0;
  let ackIsReconnect = false;
  let heldToken = '';
  let sourceToken = '';
  let idleMs = WS_IDLE_TIMEOUT_MS;
  let connectTimer: unknown = null;
  let idleTimer: unknown = null;
  let reconnectTimer: unknown = null;

  const clr = (id: unknown): null => {
    if (id !== null) clearT(id);
    return null;
  };

  const teardown = () => {
    connectTimer = clr(connectTimer);
    idleTimer = clr(idleTimer);
    const s = sock;
    sock = null;
    connected = false;
    if (s) {
      s.onopen = null;
      s.onmessage = null;
      s.onclose = null;
      s.onerror = null;
      try {
        s.close();
      } catch {
        // ignore
      }
    }
  };

  const stopWith = (cb: () => void) => {
    if (stopped) return;
    stopped = true;
    reconnectTimer = clr(reconnectTimer);
    teardown();
    cb();
  };

  const openSocket: (socketUrl: string, asReconnect: boolean) => void = (
    socketUrl,
    asReconnect,
  ) => {
    ackIsReconnect = asReconnect;
    let s: ClientSocket;
    try {
      s = makeSocket(socketUrl);
    } catch {
      failAttempt();
      return;
    }
    sock = s;
    s.onopen = () => {
      if (stopped || sock !== s) return;
      s.send(
        JSON.stringify({
          id: 1,
          connect: { data: { sourceToken, streamToken: heldToken } },
        }),
      );
    };
    s.onmessage = (e) => {
      if (stopped || sock !== s) return;
      const raw = String(e.data);
      let any = false;
      for (const line of raw.split('\n')) {
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj(parsed)) continue;
        any = true;
        onFrame(parsed, s);
        if (stopped || sock !== s) return;
      }
      if (any) resetIdle();
    };
    s.onclose = (e) => {
      if (stopped || sock !== s) return;
      const code = typeof e.code === 'number' ? e.code : 0;
      if (!connected) {
        if (!preAckRefusal(code)) failAttempt();
        return;
      }
      applyDisconnect(classifyDisconnect(code, e.reason));
    };
    s.onerror = () => {
      if (stopped || sock !== s) return;
      if (!connected) failAttempt();
    };
    connectTimer = setT(() => {
      connectTimer = null;
      if (stopped || connected || sock !== s) return;
      failAttempt();
    }, WS_CONNECT_TIMEOUT_MS);
  };

  const reconnectAttempt = () => {
    if (stopped) return;
    if (now() - reconnectStartedAt >= RECONNECT_WINDOW_MS) {
      stopWith(handlers.onConnectFailed);
      return;
    }
    openSocket(url, true);
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== null) return;
    reconnectMode = true;
    const cap =
      attempt === 0
        ? RECONNECT_RESYNC_JITTER_MS
        : Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** (attempt - 1));
    attempt += 1;
    const delay = Math.floor(random() * cap);
    reconnectTimer = setT(() => {
      reconnectTimer = null;
      reconnectAttempt();
    }, delay);
  };

  const beginReconnect = () => {
    if (stopped) return;
    reconnectMode = true;
    attempt = 0;
    failStreak = 0;
    reconnectStartedAt = now();
    teardown();
    scheduleReconnect();
  };

  function failAttempt(): void {
    if (stopped) return;
    if (reconnectMode) {
      failStreak += 1;
      teardown();
      if (
        failStreak >= RECONNECT_FAIL_LIMIT ||
        now() - reconnectStartedAt >= RECONNECT_WINDOW_MS
      ) {
        stopWith(handlers.onConnectFailed);
      } else {
        scheduleReconnect();
      }
      return;
    }
    stopWith(handlers.onConnectFailed);
  }

  const resetIdle = () => {
    idleTimer = clr(idleTimer);
    if (stopped || !connected) return;
    idleTimer = setT(() => {
      idleTimer = null;
      if (stopped || !connected) return;
      beginReconnect();
    }, idleMs);
  };

  // Codes that answer a connect come first; each one ends in a single handler.
  const preAckRefusal = (code: number): boolean => {
    if (code === REFUSED_CODE) {
      stopWith(handlers.onRefused);
      return true;
    }
    if (code === ORIGIN_REFUSED_CODE) {
      stopWith(handlers.onConnectFailed);
      return true;
    }
    if (isAuthErrorCode(code)) {
      stopWith(handlers.onAuthError);
      return true;
    }
    return false;
  };

  const classifyDisconnect = (
    code: number,
    reason?: string,
  ): 'refused' | 'auth' | 'reconnect' | 'fail' => {
    if (code === REFUSED_CODE) return 'refused';
    if (isAuthErrorCode(code)) return 'auth';
    if (code === ORIGIN_REFUSED_CODE) return 'fail';
    const advice = parseReason(reason);
    if (advice === false) return 'fail';
    if (advice === true) return 'reconnect';
    return isReconnectCode(code) ? 'reconnect' : 'fail';
  };

  const applyDisconnect = (kind: 'refused' | 'auth' | 'reconnect' | 'fail') => {
    if (kind === 'refused') stopWith(handlers.onRefused);
    else if (kind === 'auth') stopWith(handlers.onAuthError);
    else if (kind === 'reconnect') beginReconnect();
    else stopWith(handlers.onConnectFailed);
  };

  const onDisconnectFrame = (d: Record<string, unknown>) => {
    const code = typeof d.code === 'number' ? d.code : 0;
    if (!connected) {
      if (!preAckRefusal(code)) failAttempt();
      return;
    }
    applyDisconnect(classifyDisconnect(code));
  };

  const replayLastState = (subs: unknown, s: ClientSocket) => {
    if (!obj(subs)) return;
    const iat = tokenIat(heldToken);
    if (iat === null) return;
    for (const channel of Object.keys(subs)) {
      if (!channel.startsWith('sdk:')) continue;
      const sub = subs[channel];
      if (!obj(sub) || !Array.isArray(sub.publications)) continue;
      for (const pub of sub.publications) {
        if (stopped || sock !== s) return;
        if (!obj(pub) || !obj(pub.data) || !obj(pub.data.payload)) continue;
        const ts = pub.data.payload.ts;
        if (typeof ts !== 'number' || ts < iat * 1000) continue;
        onPush({ channel, pub });
      }
    }
  };

  const onConnectOk = (connect: Record<string, unknown>, s: ClientSocket) => {
    if (connected) return;
    connected = true;
    attempt = 0;
    failStreak = 0;
    reconnectMode = false;
    connectTimer = clr(connectTimer);
    const ping = connect.ping;
    idleMs =
      typeof ping === 'number' && ping > 0
        ? 2 * ping * 1000 + WS_PONG_TIMEOUT_MS
        : WS_IDLE_TIMEOUT_MS;
    resetIdle();
    const wasReconnect = ackIsReconnect;
    ackIsReconnect = false;
    handlers.onConnected?.();
    if (wasReconnect) {
      handlers.onReconnect();
      return;
    }
    if (stopped || sock !== s) return;
    replayLastState(connect.subs, s);
  };

  const onReplyError = (id: number, error: Record<string, unknown>) => {
    if (id !== 1) return;
    const code = typeof error.code === 'number' ? error.code : 0;
    if (!connected && !preAckRefusal(code)) {
      failAttempt();
    }
  };

  const onPush = (push: Record<string, unknown>) => {
    const channel = push.channel;
    const pub = push.pub;
    if (typeof channel !== 'string' || !obj(pub)) return;
    const data = pub.data;
    if (!obj(data)) return;
    const type = data.type;
    const payload = data.payload;
    if (typeof type !== 'string' || !obj(payload)) return;
    if (channel.startsWith('sdk-s:')) handlers.onSource(type, payload);
    else if (channel.startsWith('sdk:')) handlers.onState(type, payload);
  };

  const onFrame = (f: Record<string, unknown>, s: ClientSocket) => {
    if (Object.keys(f).length === 0) {
      sock?.send('{}');
      return;
    }
    if (obj(f.push)) {
      onPush(f.push);
      return;
    }
    if (obj(f.disconnect)) {
      onDisconnectFrame(f.disconnect);
      return;
    }
    if (typeof f.id !== 'number') return;
    if (obj(f.error)) {
      onReplyError(f.id, f.error);
      return;
    }
    if (f.id === 1 && obj(f.connect)) onConnectOk(f.connect, s);
  };

  // The stored stream token is read when the frame is built, so every
  // reconnect sends the newest one.
  const connect = (socketUrl: string, streamToken: string, src: string) => {
    if (stopped) return;
    reconnectTimer = clr(reconnectTimer);
    teardown();
    url = socketUrl;
    heldToken = streamToken;
    sourceToken = src;
    reconnectMode = false;
    attempt = 0;
    failStreak = 0;
    openSocket(socketUrl, false);
  };

  const setStreamToken = (token: string) => {
    heldToken = token;
  };

  const close = () => {
    stopped = true;
    reconnectTimer = clr(reconnectTimer);
    teardown();
  };

  return {
    get connected() {
      return connected;
    },
    get streamToken() {
      return heldToken;
    },
    connect,
    setStreamToken,
    close,
  };
}
