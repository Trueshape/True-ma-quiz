import sharp from 'sharp';
import {
  DEZOOM_STEP_MS, blockyConfig, dezoomConfig, dezoomLevel, revealProgress, revealedTiles, squareGrid, tileOrder, type RevealConfig,
} from '@/lib/reveal';
import { seededOrder } from '@/lib/seeded';

export { DEZOOM_STEP_MS };
import type { Question } from '@/lib/supabase';

/*
  Server side of De-zoom and Blocky in live games: players never receive the picture itself
  while a question runs, only the part already revealed, drawn here. Used by app/api/reveal.
  The maths are the ones of lib/reveal.ts, so what players see matches the scoring.
*/

/** What the database gives the server about the running question (player_reveal_source). */
export type RevealSource = {
  question_id: string;
  type: 'dezoom' | 'blocky';
  image_url: string;
  reveal_config: RevealConfig | null;
  time_limit_ms: number;
  elapsed_ms: number;
};

const MAX_SIDE = 1000;
const SOLID = '#334155';

/** The part of a w x h picture seen at `zoom` around the focus point, which stays put as it zooms. */
export function dezoomCrop(w: number, h: number, fx: number, fy: number, zoom: number) {
  const width = Math.max(1, Math.min(w, Math.round(w / zoom)));
  const height = Math.max(1, Math.min(h, Math.round(h / zoom)));
  return { left: Math.round(fx * (w - width)), top: Math.round(fy * (h - height)), width, height };
}

/** False for loopback, private, link-local, shared and multicast addresses (IPv4 and IPv6). */
export function isPublicIp(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v.includes(':')) {
    if (v.startsWith('::ffff:')) return isPublicIp(v.slice(7));
    return !(v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff'));
  }
  const [a, b] = v.split('.').map(Number);
  return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224);
}

/** Pictures above this many pixels are refused before decoding (a small file can hide a huge picture). */
export const MAX_INPUT_PIXELS = 40_000_000;

/** A downloaded picture made upright and at most 3000 px a side, so each frame decodes a small JPEG. */
export function normalizePicture(buf: Buffer): Promise<Buffer> {
  return sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize({ width: 3000, height: 3000, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/** Only https pictures on public hosts: the server must not be made to read internal addresses. */
export function isAllowedImageUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !isPublicIp(host)) return false;
  if (host.includes(':')) return false; // IPv6 literals: not needed for pictures, hard to vet
  return true;
}

/** The De-zoom frame: JPEG of the region visible one step ahead, plus how much to zoom it in at first. */
export async function renderDezoom(picture: Buffer, src: RevealSource): Promise<{ image: Buffer; scaleFrom: number; focusX: number; focusY: number }> {
  const q = { type: src.type, reveal_config: src.reveal_config, time_limit_ms: src.time_limit_ms } as Question;
  const c = dezoomConfig(q);
  const base = sharp(picture).rotate();
  const { data, info } = await base.toBuffer({ resolveWithObject: true });
  const zoomNow = dezoomLevel(c, revealProgress(q, src.elapsed_ms));
  const zoomNext = dezoomLevel(c, revealProgress(q, src.elapsed_ms + DEZOOM_STEP_MS));
  const crop = dezoomCrop(info.width, info.height, c.focus_x, c.focus_y, zoomNext);
  const image = await sharp(data)
    .extract(crop)
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
  return { image, scaleFrom: zoomNow / zoomNext, focusX: c.focus_x, focusY: c.focus_y };
}

function cardsSvg(cols: number, rows: number, t: number, hidden: number[]): Buffer {
  const pad = Math.max(1, Math.round(t * 0.04));
  const cards = hidden
    .map((i) => {
      const x = (i % cols) * t;
      const y = Math.floor(i / cols) * t;
      return `<rect x="${x + pad}" y="${y + pad}" width="${t - pad * 2}" height="${t - pad * 2}" fill="url(#g)"/>` +
        `<text x="${x + t / 2}" y="${y + t / 2}" font-size="${Math.round(t * 0.5)}" font-family="sans-serif" font-weight="bold" fill="#fff" fill-opacity="0.85" text-anchor="middle" dominant-baseline="central">?</text>`;
    })
    .join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${cols * t}" height="${rows * t}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#db2777"/></linearGradient></defs><rect width="100%" height="100%" fill="#0f172a"/>${cards}</svg>`
  );
}

function outlineSvg(cols: number, rows: number, t: number, hidden: number[]): Buffer {
  const rects = hidden
    .map((i) => `<rect x="${(i % cols) * t + 0.5}" y="${Math.floor(i / cols) * t + 0.5}" width="${t - 1}" height="${t - 1}" fill="none" stroke="#000" stroke-opacity="0.35"/>`)
    .join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cols * t}" height="${rows * t}">${rects}</svg>`);
}

/** The Blocky picture: opened tiles from the picture, the others covered in the chosen style. */
export async function renderBlocky(picture: Buffer, src: RevealSource): Promise<Buffer> {
  const c = blockyConfig({ reveal_config: src.reveal_config });
  const { data, info } = await sharp(picture).rotate().toBuffer({ resolveWithObject: true });
  const { cols, rows } = c.cols != null && c.rows != null ? { cols: c.cols, rows: c.rows } : squareGrid(c.tiles, info.width, info.height);

  // Square tiles: crop around the centre, then scale so each tile is a whole number of pixels.
  const side = Math.min(info.width / cols, info.height / rows);
  const cropW = Math.max(1, Math.floor(side * cols));
  const cropH = Math.max(1, Math.floor(side * rows));
  const t = Math.max(8, Math.floor(Math.min(MAX_SIDE / Math.max(cols, rows), side)));
  const W = cols * t;
  const H = rows * t;
  const full = await sharp(data)
    .extract({ left: Math.floor((info.width - cropW) / 2), top: Math.floor((info.height - cropH) / 2), width: cropW, height: cropH })
    .resize(W, H, { fit: 'fill' })
    .removeAlpha()
    .png()
    .toBuffer();

  const total = cols * rows;
  const order = tileOrder(cols, rows, c.order, src.question_id);
  const visible = new Set(order.slice(0, revealedTiles(c, src.elapsed_ms, total)));
  const hidden: number[] = [];
  for (let i = 0; i < total; i++) if (!visible.has(i)) hidden.push(i);
  const tile = (i: number) => ({ left: (i % cols) * t, top: Math.floor(i / cols) * t, width: t, height: t });
  const tileOf = (i: number) => sharp(full).extract(tile(i)).toBuffer();

  // The covered picture, by style.
  let cover: Buffer;
  if (c.style === 'pixel') {
    cover = await sharp(await sharp(full).resize(cols, rows, { kernel: 'cubic' }).toBuffer()).resize(W, H, { kernel: 'nearest' }).png().toBuffer();
  } else if (c.style === 'blur') {
    const per = Math.pow(2, 3 - c.blur);
    const small = await sharp(full).resize(Math.max(1, Math.round(cols * per)), Math.max(1, Math.round(rows * per))).toBuffer();
    cover = await sharp(small).resize(W, H, { kernel: 'cubic' }).png().toBuffer();
  } else if (c.style === 'solid') {
    cover = await sharp({ create: { width: W, height: H, channels: 3, background: SOLID } }).png().toBuffer();
  } else if (c.style === 'cards') {
    cover = await sharp(cardsSvg(cols, rows, t, hidden)).png().toBuffer();
  } else if (c.style === 'noise') {
    const nw = cols * 8;
    const nh = rows * 8;
    const noise = Buffer.alloc(nw * nh);
    for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(Math.random() * 256);
    cover = await sharp(noise, { raw: { width: nw, height: nh, channels: 1 } }).resize(W, H, { kernel: 'nearest' }).toColourspace('srgb').png().toBuffer();
  } else {
    // Shuffled: each covered tile shows another covered tile, the same for everyone. A last
    // covered tile would show itself, so it gets a plain colour instead.
    const mixed = seededOrder(hidden.length, `${src.question_id}:${hidden.length}`).map((k) => hidden[k]);
    const plain = await sharp({ create: { width: t, height: t, channels: 3, background: SOLID } }).png().toBuffer();
    const pieces = await Promise.all(mixed.map(async (tileIndex, k) => ({ input: mixed.length > 1 ? await tileOf(mixed[(k + 1) % mixed.length]) : plain, ...tile(tileIndex) })));
    cover = await sharp(full).composite(pieces.map(({ input, left, top }) => ({ input, left, top }))).png().toBuffer();
  }

  const opened = await Promise.all(Array.from(visible).map(async (i) => ({ input: await tileOf(i), left: tile(i).left, top: tile(i).top })));
  const layers = c.style === 'cards' ? opened : [...opened, { input: outlineSvg(cols, rows, t, hidden), left: 0, top: 0 }];
  return sharp(cover).composite(layers).jpeg({ quality: 82 }).toBuffer();
}
