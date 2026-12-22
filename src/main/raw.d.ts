declare module '*?raw' {
  const content: string;
  export default content;
}

/** Commit of the public source a release was built from; empty in every other build (electron.vite.config.ts). */
declare const __BUILD_COMMIT__: string;

declare module 'snappyjs' {
  export function uncompress(data: Uint8Array): Uint8Array;
}
