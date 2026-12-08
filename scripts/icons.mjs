// Derives every icon from desktop/assets/icon.svg; iconutil packs the .icns, so that part is macOS only.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const SOURCE = 'desktop/assets/icon.svg';
/** The plate without the canvas around it: what a favicon shows. */
const PLATE = '100 100 824 824';

/**
 * @typedef {object} Variant
 * @property {boolean} small the bold drawing for 32 px and below
 * @property {boolean} bleed only the plate, without the padding of the macOS icon grid
 * @property {boolean} [square] no rounded corners (iOS rounds a home screen icon itself)
 */

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

/**
 * @param {Variant} variant
 * @returns {Promise<string>}
 */
async function svg(variant) {
  await page.setContent(readFileSync(SOURCE, 'utf8'));
  return page.evaluate(
    ({ variant, plate }) => {
      const root = document.querySelector('svg');
      if (!root) throw new Error('no svg in the source');
      /** @type {(id: string) => Element} */
      const part = (id) => {
        const el = root.querySelector(`#${id}`);
        if (!el) throw new Error(`the source has no #${id}`);
        return el;
      };
      part(variant.small ? 'mark' : 'mark-small').remove();
      if (variant.small) part('mark-small').removeAttribute('display');
      if (variant.bleed) {
        root.setAttribute('viewBox', plate);
        part('rim').remove();
      }
      if (variant.square) part('plate').removeAttribute('rx');
      for (const node of [...root.childNodes]) if (node.nodeType === Node.COMMENT_NODE) node.remove();
      return `${root.outerHTML.replace(/\n\s*\n/g, '\n')}\n`;
    },
    { variant, plate: PLATE },
  );
}

/**
 * @param {string} file
 * @param {number} px
 * @param {Variant} variant
 */
async function png(file, px, variant) {
  await page.setViewportSize({ width: px, height: px });
  const src = `data:image/svg+xml;base64,${Buffer.from(await svg(variant)).toString('base64')}`;
  await page.setContent(`<body style="margin:0"><img src="${src}" width="${px}" height="${px}" style="display:block">`);
  writeFileSync(file, await page.screenshot({ omitBackground: true }));
}

// web: an SVG favicon, a PNG for browsers that want one, and the iOS home screen icon
writeFileSync('web/favicon.svg', await svg({ small: true, bleed: true }));
await png('web/favicon-32.png', 32, { small: true, bleed: true });
await png('web/apple-touch-icon.png', 180, { small: false, bleed: true, square: true });

// desktop: the window icon, and the .icns that desktop/bundle.cjs puts in ezAI.app
await png('desktop/assets/icon.png', 1024, { small: false, bleed: false });
if (process.platform === 'darwin') {
  const work = mkdtempSync(join(tmpdir(), 'ezai-icons-'));
  const iconset = join(work, 'icon.iconset');
  mkdirSync(iconset);
  for (const [px, name] of /** @type {[number, string][]} */ ([
    [16, 'icon_16x16'],
    [32, 'icon_16x16@2x'],
    [32, 'icon_32x32'],
    [64, 'icon_32x32@2x'],
    [128, 'icon_128x128'],
    [256, 'icon_128x128@2x'],
    [256, 'icon_256x256'],
    [512, 'icon_256x256@2x'],
    [512, 'icon_512x512'],
    [1024, 'icon_512x512@2x'],
  ]))
    await png(join(iconset, `${name}.png`), px, { small: px <= 32, bleed: false });
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', 'desktop/assets/icon.icns']);
  rmSync(work, { recursive: true, force: true });
} else console.warn('not on macOS: desktop/assets/icon.icns is left as it is');

await browser.close();
console.log('icons written');
