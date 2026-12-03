import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { dezoomCrop, isAllowedImageUrl, isPublicIp, renderBlocky, renderDezoom, type RevealSource } from '@/lib/reveal-render';
import { tileOrder } from '@/lib/reveal';

// A 400 x 200 test picture: left half red, right half blue.
let picture: Buffer;
beforeAll(async () => {
  const half = (color: string) => sharp({ create: { width: 200, height: 200, channels: 3, background: color } }).png().toBuffer();
  picture = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#000' } })
    .composite([{ input: await half('#ff0000'), left: 0, top: 0 }, { input: await half('#0000ff'), left: 200, top: 0 }])
    .png()
    .toBuffer();
});

const pixel = async (img: Buffer, x: number, y: number) => {
  const { data, info } = await sharp(img).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i], data[i + 1], data[i + 2]];
};
const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 40);

const source = (over: Partial<RevealSource>): RevealSource => ({
  question_id: 'q1', type: 'blocky', image_url: 'https://x.test/a.png', reveal_config: {}, time_limit_ms: 30000, elapsed_ms: 0, ...over,
});

describe('which addresses the server may download', () => {
  it('only https on public hosts', () => {
    expect(isAllowedImageUrl('https://images.example.com/a.jpg')).toBe(true);
    for (const bad of ['http://example.com/a.jpg', 'https://localhost/a.jpg', 'https://127.0.0.1/a', 'https://169.254.169.254/latest', 'https://10.0.0.5/a', 'https://192.168.1.1/a', 'https://[::1]/a', 'file:///etc/passwd', 'https://user:pw@example.com/a', 'not a url']) {
      expect(isAllowedImageUrl(bad)).toBe(false);
    }
  });
});

describe('De-zoom on the server', () => {
  it('the zoomed region keeps the focus point in place', () => {
    expect(dezoomCrop(400, 200, 0.5, 0.5, 1)).toEqual({ left: 0, top: 0, width: 400, height: 200 });
    expect(dezoomCrop(400, 200, 0.5, 0.5, 4)).toEqual({ left: 150, top: 75, width: 100, height: 50 });
    expect(dezoomCrop(400, 200, 0, 1, 4)).toEqual({ left: 0, top: 150, width: 100, height: 50 });
  });

  it('at the start players only get the zoomed-in corner, never the whole picture', async () => {
    const frame = await renderDezoom(picture, source({ type: 'dezoom', reveal_config: { start_zoom: 8, end_zoom: 1, focus_x: 0, focus_y: 0 } }));
    const meta = await sharp(frame.image).metadata();
    expect(meta.width! * meta.height!).toBeLessThan(400 * 200 / 40);
    expect(near(await pixel(frame.image, meta.width! - 1, 0), [255, 0, 0])).toBe(true); // no blue: the right half is not sent
    expect(frame.scaleFrom).toBeGreaterThan(1);
  });

  it('at the end the whole picture is sent', async () => {
    const frame = await renderDezoom(picture, source({ type: 'dezoom', elapsed_ms: 30000, reveal_config: { start_zoom: 8, end_zoom: 1 } }));
    const meta = await sharp(frame.image).metadata();
    expect([meta.width, meta.height]).toEqual([400, 200]);
    expect(frame.scaleFrom).toBe(1);
  });
});

describe('Blocky on the server', () => {
  const cfg = { cols: 2, rows: 1, tiles: 2, tiles_per_step: 1, step_ms: 5000, order: 'random' as const };

  it.each(['pixel', 'blur', 'solid', 'shuffle', 'cards', 'noise'] as const)('style %s: opened tiles show the picture, closed ones do not', async (style) => {
    const opened = tileOrder(2, 1, 'random', 'q1')[0];
    const img = await renderBlocky(picture, source({ elapsed_ms: 6000, reveal_config: { ...cfg, style } }));
    const meta = await sharp(img).metadata();
    expect([meta.width, meta.height]).toEqual([400, 200]);
    const openedColor = opened === 0 ? [255, 0, 0] : [0, 0, 255];
    const closedColor = opened === 0 ? [0, 0, 255] : [255, 0, 0];
    const at = (tileIndex: number) => pixel(img, tileIndex * 200 + 100, 100);
    expect(near(await at(opened), openedColor)).toBe(true);
    if (style !== 'pixel' && style !== 'blur') expect(near(await at(1 - opened), closedColor)).toBe(false);
  });

  it('pixelated tiles show only one colour per tile', async () => {
    const img = await renderBlocky(picture, source({ elapsed_ms: 0, reveal_config: { ...cfg, cols: 4, rows: 2, tiles: 8, style: 'pixel' } }));
    expect(near(await pixel(img, 10, 10), await pixel(img, 90, 90))).toBe(true);
    expect(near(await pixel(img, 10, 10), [255, 0, 0])).toBe(true);
  });

  it('nothing is opened at the start, everything at the end', async () => {
    const start = await renderBlocky(picture, source({ reveal_config: { ...cfg, style: 'solid' } }));
    expect(near(await pixel(start, 100, 100), [0x33, 0x41, 0x55])).toBe(true);
    const end = await renderBlocky(picture, source({ elapsed_ms: 60000, reveal_config: { ...cfg, style: 'solid' } }));
    expect(near(await pixel(end, 100, 100), [255, 0, 0])).toBe(true);
    expect(near(await pixel(end, 300, 100), [0, 0, 255])).toBe(true);
  });
});

describe('isPublicIp', () => {
  it('refuses private, loopback and link-local addresses, IPv4 and IPv6', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPublicIp(ip)).toBe(false);
    }
    for (const ip of ['93.184.215.14', '8.8.8.8', '2606:4700::1111']) expect(isPublicIp(ip)).toBe(true);
  });
});
