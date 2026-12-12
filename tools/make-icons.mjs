/**
 * Draws the extension icons (a red "no entry" octagon) as PNG files, so the project
 * needs no image editor. A grey version is used while blocking is switched off.
 * Run: npm run build:icons
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'extension', 'icons');

const VARIANTS = {
  icon: { fill: [211, 47, 47], edge: [150, 20, 20] },
  'icon-off': { fill: [140, 140, 140], edge: [95, 95, 95] },
};
const SIZES = [16, 32, 48, 128];

/** Returns RGBA pixels. Each pixel is sampled 4x4 times for smooth (anti-aliased) edges. */
function draw(size, { fill, edge }) {
  const pixels = Buffer.alloc(size * size * 4);
  const SS = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          // Coordinates from -1 to 1, centre of the icon at 0,0.
          const px = ((x + (sx + 0.5) / SS) / size) * 2 - 1;
          const py = ((y + (sy + 0.5) / SS) / size) * 2 - 1;
          const color = shade(px, py, fill, edge);
          if (color) {
            r += color[0]; g += color[1]; b += color[2]; a += 1;
          }
        }
      }
      const i = (y * size + x) * 4;
      const n = SS * SS;
      if (a > 0) {
        pixels[i] = Math.round(r / a);
        pixels[i + 1] = Math.round(g / a);
        pixels[i + 2] = Math.round(b / a);
      }
      pixels[i + 3] = Math.round((a / n) * 255);
    }
  }
  return pixels;
}

function shade(x, y, fill, edge) {
  const inOctagon = (s) => Math.abs(x) <= s && Math.abs(y) <= s && Math.abs(x) + Math.abs(y) <= s * Math.SQRT2;
  if (!inOctagon(0.96)) return null; // outside: transparent
  if (!inOctagon(0.86)) return edge; // dark rim
  if (Math.abs(y) <= 0.15 && Math.abs(x) <= 0.58) return [255, 255, 255]; // white bar
  return fill;
}

/** Minimal PNG encoder: 8-bit RGBA, no interlacing. */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter type "none" for this row
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8); // bit depth 8, colour type RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

await mkdir(OUT, { recursive: true });
for (const [name, colors] of Object.entries(VARIANTS)) {
  for (const size of SIZES) {
    await writeFile(path.join(OUT, `${name}-${size}.png`), encodePng(size, size, draw(size, colors)));
  }
}
console.log(`Icons written to ${path.relative(ROOT, OUT)}`);
