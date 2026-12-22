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
  onProject(type: string, payload: Record<string, unknown>): void;
  onAuthError(): void;
  onConnectFailed(retryWs: boolean): void;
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
  readonly token: string;
  connect(url: string, token: string): void;
  refresh(token: string): void;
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

export function isAuthErrorCode(code: number): boolean {
  return code === 101 || code === 109 || code === 110 || code === 3500;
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
  let nextId = 2;
  let pendingRefreshId: number | null = null;
  let heldToken = '';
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
    pendingRefreshId = null;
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
      s.send(JSON.stringify({ id: 1, connect: { token: heldToken } }));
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
        onFrame(parsed);
        if (stopped || sock !== s) return;
      }
      if (any) resetIdle();
    };
    s.onclose = (e) => {
      if (stopped || sock !== s) return;
      if (!connected) {
        const code = typeof e.code === 'number' ? e.code : 0;
        if (isAuthErrorCode(code)) {
          stopWith(handlers.onAuthError);
          return;
        }
        failAttempt();
        return;
      }
      const code = typeof e.code === 'number' ? e.code : 0;
      const kind = classifyDisconnect(code, e.reason);
      if (kind === 'auth') {
        stopWith(handlers.onAuthError);
        return;
      }
      if (kind === 'reconnect') {
        beginReconnect();
        return;
      }
      stopWith(() => handlers.onConnectFailed(false));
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
      stopWith(() => handlers.onConnectFailed(true));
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
        stopWith(() => handlers.onConnectFailed(true));
      } else {
        scheduleReconnect();
      }
      return;
    }
    stopWith(() => handlers.onConnectFailed(false));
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

  const classifyDisconnect = (
    code: number,
    reason?: string,
  ): 'auth' | 'reconnect' | 'fail' => {
    if (isAuthErrorCode(code)) return 'auth';
    const advice = parseReason(reason);
    if (advice === false) return 'fail';
    if (advice === true) return 'reconnect';
    return isReconnectCode(code) ? 'reconnect' : 'fail';
  };

  const onDisconnectFrame = (d: Record<string, unknown>) => {
    const code = typeof d.code === 'number' ? d.code : 0;
    if (!connected) {
      if (isAuthErrorCode(code)) {
        stopWith(handlers.onAuthError);
        return;
      }
      failAttempt();
      return;
    }
    const kind = classifyDisconnect(code);
    if (kind === 'auth') {
      stopWith(handlers.onAuthError);
      return;
    }
    if (kind === 'reconnect') {
      beginReconnect();
      return;
    }
    stopWith(() => handlers.onConnectFailed(false));
  };

  const onConnectOk = (connect: Record<string, unknown>) => {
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
    if (wasReconnect) handlers.onReconnect();
  };

  const onReplyError = (id: number, error: Record<string, unknown>) => {
    const code = typeof error.code === 'number' ? error.code : 0;
    if (id === 1) {
      if (isAuthErrorCode(code)) {
        stopWith(handlers.onAuthError);
        return;
      }
      if (reconnectMode) {
        failAttempt();
        return;
      }
      stopWith(() => handlers.onConnectFailed(false));
      return;
    }
    if (pendingRefreshId !== null && id === pendingRefreshId) {
      pendingRefreshId = null;
      if (isAuthErrorCode(code)) {
        stopWith(handlers.onAuthError);
        return;
      }
      if (isReconnectCode(code)) {
        beginReconnect();
        return;
      }
      stopWith(() => handlers.onConnectFailed(false));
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
    if (channel.startsWith('sdk-p:')) handlers.onProject(type, payload);
    else if (channel.startsWith('sdk:')) handlers.onState(type, payload);
  };

  const onFrame = (f: Record<string, unknown>) => {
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
    if (f.id === 1) {
      if (obj(f.connect)) onConnectOk(f.connect);
      return;
    }
    if (
      pendingRefreshId !== null &&
      f.id === pendingRefreshId &&
      obj(f.refresh)
    ) {
      pendingRefreshId = null;
    }
  };

  const connect = (socketUrl: string, token: string) => {
    if (stopped) return;
    reconnectTimer = clr(reconnectTimer);
    teardown();
    url = socketUrl;
    heldToken = token;
    reconnectMode = false;
    attempt = 0;
    failStreak = 0;
    openSocket(socketUrl, false);
  };

  const refresh = (token: string) => {
    heldToken = token;
    if (stopped || !connected || !sock) return;
    const id = nextId++;
    pendingRefreshId = id;
    sock.send(JSON.stringify({ id, refresh: { token } }));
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
    get token() {
      return heldToken;
    },
    connect,
    refresh,
    close,
  };
}
