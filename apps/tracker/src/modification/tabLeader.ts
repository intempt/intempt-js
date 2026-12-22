export type TabRole = 'leader' | 'follower' | 'standalone';

export type RelayMessage =
  | { kind: 'state'; payload: Record<string, unknown> }
  | {
      kind: 'source';
      type: 'kill' | 'restore';
      payload: Record<string, unknown>;
    }
  | { kind: 'sync'; reply?: true };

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

export const createTabLeader: TabLeaderFactory = (deps) => {
  // v2: a tab running the old protocol must not share a lock or channel with
  // this one; mixed tabs run independent sockets until the old ones close.
  const name = `intempt:stream:v2:${deps.clientToken}`;
  const win = deps.win ?? (window as unknown as WindowLike);
  let role: TabRole | null = null;
  let stopped = false;
  let hidden = false;
  let ch: BroadcastChannelLike | null = null;
  let release: (() => void) | null = null;
  let abort: AbortController | null = null;
  let lastSync: Record<string, unknown> | null = null;
  let roleCb: ((r: TabRole) => void) | null = null;
  let msgCb: ((m: RelayMessage) => void) | null = null;

  const set = (next: TabRole) => {
    if (role === next) return;
    role = next;
    roleCb?.(next);
  };

  const obj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object';

  const onMsg = (e: MessageEvent) => {
    const d = e.data;
    if (!obj(d) || d.v !== 1) return;
    if (d.k === 'hello') {
      if (ch && role === 'leader' && lastSync) {
        ch.postMessage({ ...lastSync, r: 1 });
      }
      return;
    }
    if (role !== 'follower') return;
    const m: RelayMessage | null =
      d.k === 'state' && obj(d.p)
        ? { kind: 'state', payload: d.p }
        : d.k === 'source' && obj(d.p) && (d.t === 'kill' || d.t === 'restore')
          ? {
              kind: 'source',
              type: d.t,
              payload: d.p,
            }
          : d.k === 'sync' && (d.r === undefined || d.r === 1)
            ? {
                kind: 'sync',
                ...(d.r === 1 ? { reply: true } : {}),
              }
            : null;
    if (m) msgCb?.(m);
  };

  const closeCh = () => {
    if (ch) {
      ch.onmessage = null;
      ch.close();
      ch = null;
    }
  };

  const clear = () => {
    release?.();
    release = null;
    abort?.abort();
    abort = null;
    closeCh();
  };

  const solo = () => {
    closeCh();
    set('standalone');
    return 'standalone' as const;
  };

  const lifecycle = (e: Event) => {
    if (e.type === 'pagehide') {
      hidden = true;
      clear();
    } else if ((e as { persisted?: boolean }).persisted) {
      hidden = false;
      void elect();
    }
  };

  const send = (m: RelayMessage) => {
    if (role !== 'leader' || !ch) return;
    const o: Record<string, unknown> = { v: 1, k: m.kind };
    if ('payload' in m) o.p = m.payload;
    else lastSync = o;
    if ('type' in m) o.t = m.type;
    ch.postMessage(o);
  };

  const elect = (): Promise<TabRole> => {
    let l = deps.locks;
    if (l === undefined) {
      try {
        l = navigator.locks ?? null;
      } catch {
        l = null;
      }
    }
    if (!l) return Promise.resolve(solo());
    if (!ch) {
      try {
        const f =
          deps.channelFactory ??
          ((n: string) =>
            new BroadcastChannel(n) as unknown as BroadcastChannelLike);
        ch = f(name);
      } catch {
        ch = null;
      }
      if (ch) ch.onmessage = onMsg;
    }
    if (!ch) return Promise.resolve(solo());
    for (const t of ['pagehide', 'pageshow'])
      win.addEventListener(t, lifecycle);
    return new Promise<TabRole>((resolve) => {
      let leader = false;
      const asked = (lock?: Lock | null): Promise<void> => {
        if (lock === null || stopped || hidden) return Promise.resolve();
        leader = true;
        set('leader');
        resolve('leader');
        return new Promise<void>((r) => {
          release = r;
        });
      };
      (
        l.request(
          name,
          { mode: 'exclusive', ifAvailable: true },
          asked,
        ) as Promise<unknown>
      ).then(
        () => {
          if (leader) return;
          if (stopped || hidden) return resolve(role ?? 'standalone');
          set('follower');
          resolve('follower');
          ch?.postMessage({ v: 1, k: 'hello' });
          const c = new AbortController();
          abort = c;
          (
            l.request(name, { mode: 'exclusive', signal: c.signal }, (lock) => {
              if (stopped || hidden) return;
              abort = null;
              return asked(lock);
            }) as Promise<unknown>
          ).catch(() => {});
        },
        () => resolve(solo()),
      );
    });
  };

  return {
    start: elect,
    role: () => role!,
    onRole(cb) {
      roleCb = cb;
      return () => {
        roleCb = null;
      };
    },
    onMessage(cb) {
      msgCb = cb;
      return () => {
        msgCb = null;
      };
    },
    publish: send,
    stop() {
      stopped = true;
      clear();
      for (const t of ['pagehide', 'pageshow'])
        win.removeEventListener(t, lifecycle);
      roleCb = null;
      msgCb = null;
    },
  };
};
