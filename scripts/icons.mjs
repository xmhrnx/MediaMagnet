// Rasterises assets/*.svg into the PNG sizes the manifest needs.
import { createRequire } from 'node:module';

// Playwright is resolved via require so a globally installed copy also works.
const { chromium } = createRequire(import.meta.url)('playwright');
import { readFile, mkdir } from 'node:fs/promises';

const targets = [
  { svg: 'assets/icon-small.svg', sizes: [16, 32] },
  { svg: 'assets/icon.svg', sizes: [48, 128] },
];

await mkdir('public/icons', { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const { svg, sizes } of targets) {
  const src = `data:image/svg+xml;base64,${(await readFile(svg)).toString('base64')}`;
  for (const size of sizes) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}</style><img src="${src}" width="${size}" height="${size}" style="display:block">`,
    );
    await page.screenshot({ path: `public/icons/icon-${size}.png`, omitBackground: true });
  }
}
await browser.close();
console.log('icons written to public/icons');
