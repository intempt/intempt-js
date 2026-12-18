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

export const createTabLeader: TabLeaderFactory = (deps) => {
  const name = `intempt:stream:${deps.clientToken}`;
  const win =
    deps.win ??
    (typeof window !== 'undefined' ? (window as unknown as WindowLike) : null);
  let role: TabRole = 'standalone';
  let notified = false;
  let stopped = false;
  let hidden = false;
  let ch: BroadcastChannelLike | null = null;
  let release: (() => void) | null = null;
  let abort: AbortController | null = null;
  let mode: Record<string, unknown> | null = null;
  let roleCb: ((r: TabRole) => void) | null = null;
  let msgCb: ((m: RelayMessage) => void) | null = null;

  const set = (next: TabRole) => {
    if (notified && role === next) return;
    notified = true;
    role = next;
    roleCb?.(next);
  };

  const obj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  const decode = (d: Record<string, unknown>): RelayMessage | null => {
    if (d.v !== 1) return null;
    if (d.k === 'state')
      return obj(d.p) ? { kind: 'state', payload: d.p } : null;
    if (d.k === 'project')
      return obj(d.p) && (d.t === 'kill' || d.t === 'restore')
        ? { kind: 'project', type: d.t as 'kill' | 'restore', payload: d.p }
        : null;
    if (d.k === 'sync')
      return d.md === 'ws' || d.md === 'sse'
        ? { kind: 'sync', mode: d.md }
        : null;
    return d.k === 'fallback' ? { kind: 'fallback' } : null;
  };

  const onMsg = (e: MessageEvent) => {
    const d = e.data;
    if (!obj(d) || d.v !== 1) return;
    if (d.k === 'hello') {
      if (role === 'leader' && mode) ch?.postMessage(mode);
      return;
    }
    if (role !== 'follower') return;
    const m = decode(d);
    if (m) msgCb?.(m);
  };

  const closeCh = () => {
    if (ch) {
      ch.onmessage = null;
      try {
        ch.close();
      } catch {
        // ignore
      }
      ch = null;
    }
  };

  const clear = (force: boolean) => {
    if (release && (force || role === 'leader')) {
      const r = release;
      release = null;
      r();
    }
    abort?.abort();
    abort = null;
    closeCh();
  };

  const solo = (done?: (r: TabRole) => void) => {
    closeCh();
    set('standalone');
    done?.('standalone');
  };

  const lifecycle = (e: Event) => {
    if (e.type === 'pagehide') {
      hidden = true;
      clear(false);
    } else if ((e as { persisted?: boolean }).persisted) {
      hidden = false;
      void elect();
    }
  };

  const send = (m: RelayMessage) => {
    if (stopped || role !== 'leader' || !ch) return;
    const o: Record<string, unknown> = { v: 1, k: m.kind };
    if ('payload' in m) o.p = m.payload;
    if ('type' in m) o.t = m.type;
    if ('mode' in m) o.md = m.mode;
    if (!('payload' in m)) mode = o;
    ch.postMessage(o);
  };

  const elect = (): Promise<TabRole> => {
    if (stopped) return Promise.resolve(role);
    let l = deps.locks;
    if (l === undefined) {
      try {
        l =
          typeof navigator !== 'undefined' && navigator.locks
            ? navigator.locks
            : null;
      } catch {
        l = null;
      }
    }
    if (!l) {
      solo();
      return Promise.resolve('standalone');
    }
    if (!ch) {
      try {
        const f =
          deps.channelFactory ??
          ((n: string) =>
            typeof BroadcastChannel === 'undefined'
              ? null
              : (new BroadcastChannel(n) as unknown as BroadcastChannelLike));
        ch = f(name);
      } catch {
        ch = null;
      }
      if (ch) ch.onmessage = onMsg;
    }
    if (!ch) {
      solo();
      return Promise.resolve('standalone');
    }
    if (win) {
      win.addEventListener('pagehide', lifecycle);
      win.addEventListener('pageshow', lifecycle);
    }
    return new Promise<TabRole>((resolve) => {
      let leader = false;
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const asked = (): Promise<void> => {
        leader = true;
        set('leader');
        resolve('leader');
        return hold;
      };
      let req: Promise<unknown>;
      try {
        req = l.request(
          name,
          { mode: 'exclusive', ifAvailable: true },
          asked,
        ) as Promise<unknown>;
      } catch {
        solo(resolve);
        return;
      }
      req.then(
        () => {
          if (leader) return;
          set('follower');
          resolve('follower');
          ch?.postMessage({ v: 1, k: 'hello' });
          if (stopped || hidden) return;
          const c = new AbortController();
          abort = c;
          try {
            (
              l.request(name, { mode: 'exclusive', signal: c.signal }, () => {
                if (stopped || hidden) return;
                abort = null;
                return asked();
              }) as Promise<unknown>
            ).then(
              () => undefined,
              () => undefined,
            );
          } catch {
            abort = null;
          }
        },
        () => solo(resolve),
      );
    });
  };

  return {
    start: elect,
    role: () => role,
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
      clear(true);
      if (win) {
        win.removeEventListener('pagehide', lifecycle);
        win.removeEventListener('pageshow', lifecycle);
      }
      roleCb = null;
      msgCb = null;
    },
  };
};
