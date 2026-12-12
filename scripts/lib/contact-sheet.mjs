// Contact sheets for the review shots: several full-size tiles composed into one image, so a
// reviewer reads a few images instead of dozens. A 2×2 sheet of 1280×800 tiles is 2560×1600 px;
// at the size a vision model reads an image, each tile keeps about 95% of its CSS-pixel size.
//
// sheetLayout() is pure (the grouping and order); renderSheet() draws one sheet in the gate's
// browser, as a page of <img> tiles with a 20 px caption strip inside each tile.

import { readFileSync } from "node:fs";

export const CAPTION_PX = 20;

/**
 * Groups tiles into sheets of at most `perSheet`, in the given order, starting a new sheet whenever
 * the tile's `group` changes (themes never share a sheet). Returns
 * [{ cols, rows, tiles: [{ ...tile, cell }] }], where cell is the tile's index in its sheet, read
 * left to right, top to bottom.
 */
export function sheetLayout(tiles, { perSheet = 4, cols = 2, groupOf = (t) => t.theme } = {}) {
  if (!Number.isInteger(perSheet) || perSheet < 1) throw new Error("perSheet must be a positive integer");
  if (!Number.isInteger(cols) || cols < 1) throw new Error("cols must be a positive integer");
  const sheets = [];
  let current = null;
  let group;
  for (const tile of tiles) {
    const g = groupOf(tile);
    if (!current || current.tiles.length >= perSheet || g !== group) {
      current = { tiles: [] };
      sheets.push(current);
      group = g;
    }
    current.tiles.push({ ...tile, cell: current.tiles.length });
  }
  for (const sheet of sheets) {
    sheet.cols = Math.min(cols, sheet.tiles.length);
    sheet.rows = Math.ceil(sheet.tiles.length / cols);
  }
  return sheets;
}

const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** The HTML of one sheet: `tiles` carry `path` (a PNG) and `caption`. */
export function sheetHtml(sheet, { tileWidth, tileHeight }) {
  const cells = sheet.tiles
    .map((t) => {
      const data = readFileSync(t.path).toString("base64");
      return `<div class="tile"><img src="data:image/png;base64,${data}" alt=""><div class="cap">${esc(t.caption)}</div></div>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#6b6f76}
.grid{display:grid;grid-template-columns:repeat(${sheet.cols},${tileWidth}px);grid-auto-rows:${tileHeight}px}
.tile{position:relative;width:${tileWidth}px;height:${tileHeight}px;overflow:hidden}
.tile img{display:block;width:${tileWidth}px;height:${tileHeight}px}
.cap{position:absolute;left:0;top:0;height:${CAPTION_PX}px;padding:0 8px;font:600 13px/${CAPTION_PX}px system-ui,sans-serif;color:#fff;background:rgba(17,19,23,.82);white-space:nowrap}
</style></head><body><div class="grid">${cells}</div></body></html>`;
}

/** Draws one sheet with Puppeteer into `outPath` (deviceScaleFactor 1, one tile per CSS pixel). */
export async function renderSheet(browser, sheet, outPath, { tileWidth, tileHeight, navTimeoutMs }) {
  const page = await browser.newPage();
  try {
    await page.setViewport({
      width: sheet.cols * tileWidth,
      height: sheet.rows * tileHeight,
      deviceScaleFactor: 1,
    });
    await page.setContent(sheetHtml(sheet, { tileWidth, tileHeight }), {
      waitUntil: "load",
      timeout: navTimeoutMs,
    });
    await page.screenshot({ path: outPath });
  } finally {
    await page.close();
  }
}
