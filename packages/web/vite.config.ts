import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// A local distributor (PORT=8080); /sessions also carries the /ws upgrade.
const target = process.env.DISTRIBUTOR ?? 'http://127.0.0.1:8080';
const [br, gz] = [promisify(brotliCompress), promisify(gzip)];

// Writes .br and .gz beside each text output, so the distributor serves them without compressing per request.
const precompress = (): Plugin => ({
  name: 'quack-precompress',
  apply: 'build',
  async writeBundle({ dir = 'dist' }, bundle) {
    const outputs = Object.values(bundle).filter((o) => /\.(js|css|html|svg|json)$/.test(o.fileName));
    const brOpts = { params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 6 } };
    await Promise.all(outputs.map(async (o) => {
      const data = Buffer.from(o.type === 'chunk' ? o.code : o.source);
      if (data.length < 1024) return;
      const file = join(dir, o.fileName);
      await Promise.all([
        br(data, brOpts).then((buf) => writeFile(`${file}.br`, buf)),
        gz(data, { level: 6 }).then((buf) => writeFile(`${file}.gz`, buf)),
      ]);
    }));
  },
});

const isVitest = Boolean(process.env.VITEST);

export default defineConfig({
  base: './',
  plugins: [react(), ...(isVitest ? [] : [tailwindcss(), precompress()])],
  server: {
    proxy: {
      '/sessions': { target, ws: true },
      '/agents': target,
      '/workflows': target,
      '/apps': target,
      '/models': target,
      '/settings': target,
      '/asks': target,
      '/artifacts': target,
      '/push': target,
      '/sentry': target,
      '/version': target,
    },
  },
  test: {
    testTimeout: 15000,
    css: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          pool: 'threads',
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          setupFiles: ['./src/setup.ts'],
          include: ['src/**/*.test.tsx'],
          exclude: ['src/render.test.tsx', 'src/session-live.test.tsx'],
          pool: 'threads',
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'dom-isolated',
          environment: 'jsdom',
          setupFiles: ['./src/setup.ts'],
          include: ['src/render.test.tsx', 'src/session-live.test.tsx'],
          pool: 'threads',
          isolate: true,
        },
      },
    ],
  },
});
