import { build, context } from 'esbuild';
import { cp, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');

await rm('dist', { recursive: true, force: true });
await cp('public', 'dist', { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const shared = {
  bundle: true,
  target: 'chrome125',
  outdir: 'dist',
  sourcemap: watch ? 'inline' : false,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions[]} */
const builds = [
  {
    ...shared,
    entryPoints: { popup: 'src/popup/popup.ts', background: 'src/background/background.ts' },
    format: 'esm',
  },
  // Injected on demand by the popup. executeScript returns the script's last expression,
  // so the footer calls the scanner after the IIFE has defined it.
  {
    ...shared,
    entryPoints: { collect: 'src/content/collect-entry.ts' },
    format: 'iife',
    globalName: '__mediaMagnetCollect',
    footer: { js: '__mediaMagnetCollect.run();' },
  },
  // On-page download buttons (registered dynamically when enabled in settings).
  {
    ...shared,
    entryPoints: { overlay: 'src/content/overlay.ts' },
    format: 'iife',
  },
];

if (watch) {
  for (const options of builds) await (await context(options)).watch();
  console.log('Watching… (public/ changes need a restart)');
} else {
  await Promise.all(builds.map((options) => build(options)));
}
