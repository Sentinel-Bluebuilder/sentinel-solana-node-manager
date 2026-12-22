import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      electron: path.resolve(process.cwd(), 'tools/rpc-load/electron-stub.ts'),
      // Its ES build imports a type from 'net' at run time (SyntaxError in plain Node); the app's bundle never loads
      // that file. The CommonJS build is the same code.
      '@xmcl/nat-api': path.resolve(process.cwd(), 'node_modules/@xmcl/nat-api/dist/index.js'),
    },
  },
});
