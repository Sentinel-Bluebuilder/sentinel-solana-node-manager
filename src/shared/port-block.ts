// ─── Port block of a node, shared by the main process and the deploy screens ───

/** Ports one protocol publishes: V2Ray and Xray take three inbounds, the others one listen port. */
export function protocolPorts(type: string): number {
  return type === 'v2ray' || type === 'xray' ? 3 : 1;
}

/** Ports a node's block takes: five for one protocol; the api port + each protocol's ports for several. */
export function nodePortCount(types: readonly string[]): number {
  if (types.length <= 1) return 5;
  return 1 + types.reduce((n, t) => n + protocolPorts(t), 0);
}
