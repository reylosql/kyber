import path from 'node:path';
import { docsKit } from 'docs-kit/vite';
import { defineConfig } from 'vite';
import * as mdxConfig from './source.config.ts';

export default defineConfig({
  plugins: docsKit(mdxConfig),
  resolve: {
    alias: {
      '@': import.meta.dirname,
      collections: path.join(import.meta.dirname, '.source'),
    },
  },
  server: { port: 3411 },
  ssr: { external: ['@vercel/og'] },
});
