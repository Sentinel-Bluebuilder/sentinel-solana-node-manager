// ─── What each RPC server was asked: counted in rpc-gateway.ts, shown in Settings and `settings.rpcUsage` ───

/** Order of service. Anything not marked is something a person is waiting for. */
export type RpcLane = 'transaction' | 'user' | 'background';

export interface MethodCount {
  calls: number;
  refused: number;
  failed: number;
}

/** What one server was asked since midnight (local time). */
export interface RpcDay {
  day: string;
  calls: number;
  refused: number;
  failed: number;
  credits: number;
  methods: Record<string, MethodCount>;
  lanes: Record<RpcLane, number>;
}

export interface RpcServerUsage extends RpcDay {
  host: string;
  resting?: { until: number; kind: 'busy' | 'credits' | 'down' | 'behind'; why: string };
  lastOkAt?: number;
  latencyMs?: number;
}

export interface RpcUsage {
  servers: RpcServerUsage[];
  /** Account reads answered from memory since the app started. */
  fromMemory: number;
}
