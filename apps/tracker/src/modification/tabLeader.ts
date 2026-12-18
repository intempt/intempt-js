export type TabRole = 'leader' | 'follower' | 'standalone';

export type RelayMessage =
  | { kind: 'state'; payload: Record<string, unknown> }
  | {
      kind: 'project';
      type: 'kill' | 'restore';
      payload: Record<string, unknown>;
    }
  | { kind: 'sync'; mode: 'ws' | 'sse' }
  | { kind: 'fallback' };

export interface BroadcastChannelLike {
  postMessage(data: unknown): void;
  close(): void;
  onmessage: ((e: MessageEvent) => void) | null;
}

export interface WindowLike {
  addEventListener(type: string, cb: (e: Event) => void): void;
  removeEventListener(type: string, cb: (e: Event) => void): void;
}

export interface TabLeaderDeps {
  clientToken: string;
  locks?: LockManager | null;
  channelFactory?: (name: string) => BroadcastChannelLike | null;
  win?: WindowLike;
}

export interface TabLeader {
  start(): Promise<TabRole>;
  role(): TabRole;
  onRole(cb: (role: TabRole) => void): () => void;
  onMessage(cb: (msg: RelayMessage) => void): () => void;
  publish(msg: RelayMessage): void;
  stop(): void;
}

export interface TabLeaderFactory {
  (deps: TabLeaderDeps): TabLeader;
}

function obj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObj(raw: unknown): Record<string, unknown> | null {
  let data = raw;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return obj(data) ? data : null;
}

export const createTabLeader: TabLeaderFactory = (deps) => {
  const name = `intempt:stream:${deps.clientToken}`;
  const roleSubs = new Set<(role: TabRole) => void>();
  const msgSubs = new Set<(msg: RelayMessage) => void>();
  let role: TabRole = 'standalone';
  let notified = false;
  let stopped = false;
  let started = false;
  let hidden = false;
  let listening = false;
  let channel: BroadcastChannelLike | null = null;
  let locksApi: LockManager | null = null;
  let release: (() => void) | null = null;
  let abort: AbortController | null = null;
  let modeMsg: Record<string, unknown> | null = null;
  const win =
    deps.win ??
    (typeof window !== 'undefined' ? (window as unknown as WindowLike) : null);

  const setRole = (next: TabRole) => {
    const changed = !notified || role !== next;
    role = next;
    notified = true;
    if (changed) for (const cb of [...roleSubs]) cb(next);
  };

  const encode = (msg: RelayMessage): Record<string, unknown> => {
    if (msg.kind === 'state') return { v: 1, k: 'state', p: msg.payload };
    if (msg.kind === 'project') {
      return { v: 1, k: 'project', t: msg.type, p: msg.payload };
    }
    if (msg.kind === 'sync') return { v: 1, k: 'sync', md: msg.mode };
    return { v: 1, k: 'fallback' };
  };

  const decode = (data: Record<string, unknown>): RelayMessage | null => {
    if (data.v !== 1) return null;
    if (data.k === 'state') {
      return obj(data.p) ? { kind: 'state', payload: data.p } : null;
    }
    if (data.k === 'project') {
      if ((data.t === 'kill' || data.t === 'restore') && obj(data.p)) {
        return { kind: 'project', type: data.t, payload: data.p };
      }
      return null;
    }
    if (data.k === 'sync') {
      return data.md === 'ws' || data.md === 'sse'
        ? { kind: 'sync', mode: data.md }
        : null;
    }
    if (data.k === 'fallback') return { kind: 'fallback' };
    return null;
  };

  const onChannel = (e: MessageEvent) => {
    if (stopped) return;
    const data = parseObj(e.data);
    if (!data || data.v !== 1) return;
    if (data.k === 'hello') {
      if (role === 'leader' && modeMsg) channel?.postMessage(modeMsg);
      return;
    }
    if (role !== 'follower') return;
    const msg = decode(data);
    if (!msg) return;
    for (const cb of [...msgSubs]) cb(msg);
  };

  const closeChannel = () => {
    if (!channel) return;
    channel.onmessage = null;
    try {
      channel.close();
    } catch {
      // ignore
    }
    channel = null;
  };

  const openChannel = (): boolean => {
    if (channel) return true;
    const factory =
      deps.channelFactory ??
      ((channelName: string): BroadcastChannelLike | null => {
        if (typeof BroadcastChannel === 'undefined') return null;
        try {
          return new BroadcastChannel(
            channelName,
          ) as unknown as BroadcastChannelLike;
        } catch {
          return null;
        }
      });
    try {
      channel = factory(name);
    } catch {
      channel = null;
    }
    if (!channel) return false;
    channel.onmessage = onChannel;
    return true;
  };

  const postHello = () => {
    channel?.postMessage({ v: 1, k: 'hello' });
  };

  const queue = () => {
    if (stopped || hidden || !locksApi) return;
    const controller = new AbortController();
    abort = controller;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let request: Promise<unknown>;
    try {
      request = locksApi.request(
        name,
        { mode: 'exclusive', signal: controller.signal },
        () => {
          if (stopped || hidden) return;
          abort = null;
          setRole('leader');
          return hold;
        },
      ) as Promise<unknown>;
    } catch {
      abort = null;
      return;
    }
    request.then(
      () => undefined,
      () => undefined,
    );
  };

  const elect = (): Promise<TabRole> => {
    if (stopped) return Promise.resolve(role);
    let locks: LockManager | null;
    if (deps.locks !== undefined) locks = deps.locks;
    else {
      try {
        locks =
          typeof navigator !== 'undefined' && navigator.locks
            ? navigator.locks
            : null;
      } catch {
        locks = null;
      }
    }
    if (!locks) {
      closeChannel();
      setRole('standalone');
      return Promise.resolve('standalone');
    }
    locksApi = locks;
    if (!openChannel()) {
      setRole('standalone');
      return Promise.resolve('standalone');
    }
    if (!listening && win) {
      win.addEventListener('pagehide', onPageHide);
      win.addEventListener('pageshow', onPageShow);
      listening = true;
    }
    return new Promise<TabRole>((resolve) => {
      let settled = false;
      let granted = false;
      const settle = (next: TabRole) => {
        if (settled) return;
        settled = true;
        resolve(next);
      };
      const hold = new Promise<void>((res) => {
        release = res;
      });
      let request: Promise<unknown>;
      try {
        request = locks.request(
          name,
          { mode: 'exclusive', ifAvailable: true },
          () => {
            granted = true;
            setRole('leader');
            settle('leader');
            return hold;
          },
        ) as Promise<unknown>;
      } catch {
        closeChannel();
        setRole('standalone');
        settle('standalone');
        return;
      }
      request.then(
        () => {
          if (granted) return;
          setRole('follower');
          settle('follower');
          postHello();
          queue();
        },
        () => {
          closeChannel();
          setRole('standalone');
          settle('standalone');
        },
      );
    });
  };

  const onPageHide = () => {
    if (stopped) return;
    hidden = true;
    if (role === 'leader' && release) {
      const r = release;
      release = null;
      r();
    }
    abort?.abort();
    abort = null;
    closeChannel();
  };

  const onPageShow = (e: Event) => {
    if (stopped) return;
    if (!(e as { persisted?: boolean }).persisted) return;
    hidden = false;
    void elect();
  };

  const publish = (msg: RelayMessage) => {
    if (stopped || role !== 'leader' || !channel) return;
    const wire = encode(msg);
    if (msg.kind === 'sync' || msg.kind === 'fallback') modeMsg = wire;
    channel.postMessage(wire);
  };

  return {
    start(): Promise<TabRole> {
      if (started) return Promise.resolve(role);
      started = true;
      return elect();
    },
    role: () => role,
    onRole(cb: (role: TabRole) => void): () => void {
      roleSubs.add(cb);
      return () => {
        roleSubs.delete(cb);
      };
    },
    onMessage(cb: (msg: RelayMessage) => void): () => void {
      msgSubs.add(cb);
      return () => {
        msgSubs.delete(cb);
      };
    },
    publish,
    stop() {
      if (stopped) return;
      stopped = true;
      if (release) {
        const r = release;
        release = null;
        r();
      }
      abort?.abort();
      abort = null;
      closeChannel();
      if (listening && win) {
        win.removeEventListener('pagehide', onPageHide);
        win.removeEventListener('pageshow', onPageShow);
        listening = false;
      }
      roleSubs.clear();
      msgSubs.clear();
    },
  };
};
