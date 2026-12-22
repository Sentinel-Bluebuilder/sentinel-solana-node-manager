// ─── Node image versions, shared by the main process and the screens ───

/** First prebuilt node image whose daemon serves several protocols per node. */
export const MULTI_PROTOCOL_MIN_IMAGE = '0.3.8';

const PREBUILT_PREFIX = 'node-manager/dvpnd:prebuilt-';

/** `node-manager/dvpnd:prebuilt-0.3.8` -> [0, 3, 8]; a source-built tag (devnet-<sha>) -> null. */
export function prebuiltImageVersion(tag: string | undefined): number[] | null {
  if (!tag?.startsWith(PREBUILT_PREFIX)) return null;
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(tag.slice(PREBUILT_PREFIX.length));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether a node image serves several protocols per node (prebuilt 0.3.8 or later). */
export function imageRunsMultiProtocol(tag: string | undefined): boolean {
  const v = prebuiltImageVersion(tag);
  if (!v) return false;
  const min = MULTI_PROTOCOL_MIN_IMAGE.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i];
  return true;
}
