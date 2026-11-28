import { build, context } from 'esbuild';
import { cp, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');

await rm('dist', { recursive: true, force: true });
await cp('public', 'dist', { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: {
    popup: 'src/popup/popup.ts',
    background: 'src/background/background.ts',
  },
  bundle: true,
  format: 'esm',
  target: 'chrome125',
  outdir: 'dist',
  sourcemap: watch ? 'inline' : false,
  // Keep output readable: the page collector is injected via Function#toString.
  minify: false,
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log('Watching… (public/ changes need a restart)');
} else {
  await build(options);
}
