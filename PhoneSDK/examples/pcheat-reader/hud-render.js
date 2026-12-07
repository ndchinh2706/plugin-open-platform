/**
 * GRAY_4 HUD rasterizer: deck text + LaTeX + chat pane -> one 600x350 bitmap.
 *
 * The firmware has no math renderer and its font is fixed, so "LaTeX mode"
 * renders on the phone instead: text with the system UI font, formulas with
 * MathJax (SVG output -> Image -> canvas). The canvas is converted to GRAY_4
 * and pushed as horizontal tiles through `display.updateImage` (each tile is
 * far below the 81,901-byte channel limit).
 *
 * MathJax exposes `tex2svg`; SVG output is vector paths, so it rasterizes
 * without needing font files inside the image.
 */
import { gray4Pack, parseRuns, tileRanges, tokenizeRuns } from './pcheat-core.js';

const TEXT_FONT = '17px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const CHAT_FONT = '13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const HEAD_FONT = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const STATUS_FONT = '15px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const LINE_H = 21;
const INK = '#e6ffe6';
const PAD = 6;

export const LAYOUT_SPLIT = { chat: { x: PAD, y: PAD, width: 588, height: 96 }, deck: { x: PAD, y: 110, width: 588, height: 208 } };
export const LAYOUT_FULL = { chat: null, deck: { x: PAD, y: PAD, width: 588, height: 312 } };

const mathCache = new Map();
let startupPromise;

export function mathAvailable() {
  return typeof window !== 'undefined' && typeof window.MathJax?.tex2svg === 'function';
}

/** MathJax builds its TeX input jax during startup; wait for it once. */
async function ensureMathReady() {
  if (!mathAvailable()) return false;
  if (!startupPromise) startupPromise = window.MathJax.startup?.promise ?? Promise.resolve();
  await startupPromise;
  return typeof window.MathJax.tex2svg === 'function';
}

async function loadMath(tex, display) {
  const key = `${display ? 'D' : 'I'}:${tex}`;
  if (mathCache.has(key)) return mathCache.get(key);
  if (!(await ensureMathReady())) return null;
  let entry = null;
  try {
    const node = window.MathJax.tex2svg(tex, { display });
    const svg = node.querySelector('svg');
    if (svg) {
      const view = (svg.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
      const width = view[2];
      const height = view[3];
      if (width > 0 && height > 0) {
        svg.setAttribute('width', String(width));
        svg.setAttribute('height', String(height));
        // MathJax paints with currentColor; inside an <img> that resolves to
        // black, which is invisible on the black HUD. Pin the ink colour.
        svg.setAttribute('color', INK);
        const source = new XMLSerializer()
          .serializeToString(svg)
          .replaceAll('currentColor', INK);
        const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = reject;
          image.src = url;
        });
        entry = { image, aspect: width / height };
      }
    }
  } catch {
    entry = null;
  }
  mathCache.set(key, entry);
  return entry;
}

function newCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function line(ctx, x1, y, x2) {
  ctx.beginPath();
  ctx.moveTo(x1, y + 0.5);
  ctx.lineTo(x2, y + 0.5);
  ctx.stroke();
}

function border(ctx, rect) {
  ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.width - 1, rect.height - 1);
}

/** Draw "INBOX" + up to four message lines inside the chat rectangle. */
function drawChat(ctx, rect, chatLines) {
  if (!rect) return;
  ctx.fillStyle = INK;
  ctx.font = HEAD_FONT;
  ctx.fillText('INBOX', rect.x + 6, rect.y + 4);
  ctx.font = CHAT_FONT;
  const max = Math.max(1, Math.floor((rect.height - 24) / 16));
  chatLines.slice(-max).forEach((text, index) => {
    ctx.fillText(text, rect.x + 6, rect.y + 20 + index * 16);
  });
}

/**
 * Flow tokens through the deck rectangle: words wrap by pixel width, inline
 * math scales to the line, display math gets its own centered line. Source
 * whitespace is preserved (it matters for the "1A 2B 3C" answer grid).
 */
function drawRuns(ctx, rect, tokens, math) {
  const left = rect.x + 6;
  const right = rect.x + rect.width - 6;
  const top = rect.y + 4;
  const bottom = rect.y + rect.height - 2;
  const spaceWidth = ctx.measureText(' ').width;

  // Nothing may spill into the status strip, even a tall formula block.
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2);
  ctx.clip();
  try {
    flow();
  } finally {
    ctx.restore();
  }

  function flow() {

  let x = left;
  let y = top;
  let atStart = true;

  const newline = () => { x = left; y += LINE_H; atStart = true; };

  for (const token of tokens) {
    if (token.type === 'nl') { newline(); continue; }

    if (token.type === 'word') {
      const width = ctx.measureText(token.text).width;
      if (!atStart) {
        if (token.space) x += spaceWidth;
        if (x + width > right) newline();
      }
      if (y + LINE_H > bottom) return;
      ctx.fillText(token.text, x, y);
      x += width;
      atStart = false;
      continue;
    }

    const entry = math.get(token.tex);
    if (!entry) {
      // MathJax unavailable or the formula failed: fall back to the source.
      const width = ctx.measureText(token.tex).width;
      if (!atStart) {
        if (token.space) x += spaceWidth;
        if (x + width > right) newline();
      }
      if (y + LINE_H > bottom) return;
      ctx.fillText(token.tex, x, y);
      x += width;
      atStart = false;
      continue;
    }

    if (token.display) {
      if (!atStart) newline();
      const avail = right - left;
      let height = Math.min(64, bottom - y);
      let width = height * entry.aspect;
      if (width > avail) { width = avail; height = width / entry.aspect; }
      if (height < 8 || y + height > bottom) return;
      ctx.drawImage(entry.image, left + (avail - width) / 2, y, width, height);
      y += Math.max(LINE_H, height + 4);
      x = left;
      atStart = true;
      continue;
    }

    let height = 18;
    let width = height * entry.aspect;
    if (!atStart) {
      if (token.space) x += spaceWidth;
      if (x + width > right) newline();
    }
    const avail = right - left;
    if (width > avail) { width = avail; height = width / entry.aspect; }
    if (y + LINE_H > bottom) return;
    ctx.drawImage(entry.image, x, y + (LINE_H - height) / 2, width, height);
    x += width;
    atStart = false;
  }
  }
}

/**
 * Render one HUD frame.
 * @param {{page: string, chatLines: string[], status: string, split: boolean}} frame
 * @returns {Promise<{tiles: {x:number,y:number,width:number,height:number,stride:number,pixels:Uint8Array}[], width:number, height:number}>}
 */
export async function renderHud({ page, chatLines = [], status = '', split = true, width = 600, height = 350 }) {
  const layout = split ? LAYOUT_SPLIT : LAYOUT_FULL;
  const runs = parseRuns(page || '');
  const tokens = tokenizeRuns(runs);
  const math = new Map();
  await Promise.all(
    runs.filter((run) => run.latex).map(async (run) => {
      const entry = await loadMath(run.content, run.display);
      if (entry) math.set(run.content, entry);
    }),
  );

  const canvas = newCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = INK;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1;
  ctx.textBaseline = 'top';

  ctx.font = TEXT_FONT;
  drawRuns(ctx, layout.deck, tokens, math);
  if (layout.chat) drawChat(ctx, layout.chat, chatLines);

  ctx.font = STATUS_FONT;
  ctx.fillText(status, PAD + 2, height - 22);

  for (const rect of [layout.chat, layout.deck]) if (rect) border(ctx, rect);

  const image = ctx.getImageData(0, 0, width, height);
  const pixels = gray4Pack(image.data, width, height);
  const stride = pixels.length / height;
  const tiles = tileRanges(height, 88).map(({ y, height: rows }) => ({
    x: 0,
    y,
    width,
    height: rows,
    stride,
    pixels: pixels.subarray(y * stride, (y + rows) * stride),
  }));

  return { tiles, width, height };
}
