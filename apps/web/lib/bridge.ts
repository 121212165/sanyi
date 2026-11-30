import type { AnalysisPacket, Budget, ClockState, Side, StrengthLabel, TimeControl } from '@sanyi/core';

export interface Capabilities {
  engines: { id: string; game: 'go'; tier: string; strength: StrengthLabel; version: string }[];
  throughput: { budgets?: Record<string, number>; singlePosition?: { maxVisits: number; visitsPerSec: number }[] } | null;
  clockAuthority: 'bridge';
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onPartial?: (packet: AnalysisPacket) => void;
};

/** Thin ws RPC to the local engine bridge. Everything strength-related is answered by the bridge, never the page. */
export class Bridge {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private connecting: Promise<Capabilities> | null = null;
  caps: Capabilities | null = null;

  onStatus: (s: 'connecting' | 'open' | 'closed') => void = () => {};

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get isConnecting(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.CONNECTING;
  }

  connect(url = `ws://${location.hostname}:8788`): Promise<Capabilities> {
    if (this.ws?.readyState === WebSocket.OPEN && this.caps) return Promise.resolve(this.caps);
    if (this.ws?.readyState === WebSocket.CONNECTING && this.connecting) return this.connecting;
    this.onStatus('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;
    let settleConnect: ((error?: Error, caps?: Capabilities) => void) | null = null;
    ws.onclose = () => {
      if (this.ws === ws) {
        this.onStatus('closed');
        this.ws = null;
        this.caps = null;
        this.failPending(new Error('bridge connection closed'));
        settleConnect?.(new Error('bridge connection closed'));
      }
    };
    ws.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(String(ev.data));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof msg.reqId === 'string' ? msg.reqId : undefined;
      if (!id) return;
      const p = this.pending.get(id);
      if (!p) return;
      if (msg.partial && typeof msg.partial === 'object') {
        p.onPartial?.(msg.partial as AnalysisPacket);
        return;
      }
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (typeof msg.error === 'string') p.reject(new Error(msg.error));
      else p.resolve(msg);
    };
    const connecting = new Promise<Capabilities>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settle(new Error('bridge connect timeout'));
        ws.close();
      }, 8000);
      const settle = (error?: Error, caps?: Capabilities) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        settleConnect = null;
        if (error) reject(error);
        else resolve(caps!);
      };
      settleConnect = settle;
      ws.addEventListener('open', async () => {
        this.onStatus('open');
        try {
          const caps = await this.rpc<Capabilities>({ op: 'capabilities' });
          this.caps = caps;
          settle(undefined, caps);
        } catch (error) {
          settle(error as Error);
          ws.close();
        }
      }, { once: true });
      ws.addEventListener('error', () => settle(new Error('bridge unreachable')), { once: true });
    });
    this.connecting = connecting;
    void connecting.finally(() => {
      if (this.connecting === connecting) this.connecting = null;
    }).catch(() => {});
    return connecting;
  }

  rpc<T>(req: Record<string, unknown>, timeoutMs = 180_000, onPartial?: (packet: AnalysisPacket) => void): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('bridge not connected'));
    const reqId = `r${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`bridge timeout on ${String(req.op)}`));
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        onPartial,
      });
      try {
        ws.send(JSON.stringify({ ...req, reqId }));
      } catch (error) {
        this.pending.delete(reqId);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  /** One engine move. `onPartial` streams while the engine keeps searching (untimed tier). */
  best(moves: string[], budget: Budget, onPartial?: (p: AnalysisPacket) => void): Promise<{ best: string; packet: AnalysisPacket }> {
    return this.rpc({ op: 'best', game: 'go', moves, budget }, 180_000, onPartial);
  }

  analyze(moves: string[], budget: Budget): Promise<{ packet: AnalysisPacket; final: boolean }> {
    return this.rpc({ op: 'analyze', game: 'go', moves, budget });
  }

  /** One batched engine pass over a whole game; shares a single search tree across turns. */
  review(moves: string[], visits = 120): Promise<{ packets?: { ply: number; packet: AnalysisPacket }[]; error?: string }> {
    return this.rpc({ op: 'review', game: 'go', moves, visits }, 600_000);
  }

  clockStart(gameId: string, tc: TimeControl, toMove: 'black' | 'white'): Promise<{ clock: ClockState }> {
    return this.rpc({ op: 'clockStart', gameId, tc, toMove });
  }

  clockMove(gameId: string, moves: string[]): Promise<{ clock: ClockState }> {
    return this.rpc({ op: 'clockMove', gameId, moves });
  }

  /** Start a recorded game. The bridge may rename the id if one already exists — use what it returns. */
  recordStart(req: { gameId: string; mode: string; tc: TimeControl; userColor: Side }): Promise<{ gameId: string }> {
    return this.rpc({ op: 'recordStart', ...req });
  }

  recordMove(req: { gameId: string; moves: string[]; by: 'user' | 'engine'; forceEval?: boolean }): Promise<{ recorded?: boolean; baseline?: unknown; error?: string }> {
    return this.rpc({ op: 'recordMove', ...req }, 20_000);
  }

  recordEnd(gameId: string, result: string, reason: string): Promise<{ recorded: boolean }> {
    return this.rpc({ op: 'recordEnd', gameId, result, reason });
  }

  close(): void {
    this.ws?.close();
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export const bridge = new Bridge();
