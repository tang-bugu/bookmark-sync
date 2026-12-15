/**
 * icons.js — generates the toolbar/store icons with no image dependencies.
 *
 * Writes an opaque-free RGBA PNG (bookmark ribbon on a rounded blue tile) at each
 * requested size. Pure zlib + pixel math so the build needs no npm packages.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (function () {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type: RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // no filter
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/** Point-in-rounded-rect test in supersampled coordinates. */
function inRoundedRect(x, y, size, radius) {
  if (x < 0 || y < 0 || x >= size || y >= size) return false;
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

/**
 * The white bookmark ribbon: a vertical band with a triangular notch cut out of
 * the bottom edge, so it reads as a bookmark even at 16px.
 */
function inRibbon(x, y, size) {
  const left = size * 0.315;
  const right = size * 0.685;
  const top = size * 0.175;
  const bottom = size * 0.825;
  if (x < left || x > right || y < top) return false;

  const halfWidth = (right - left) / 2;
  const cx = (left + right) / 2;
  const distFromCenter = Math.abs(x - cx) / halfWidth; // 0 at centre, 1 at edges
  const notchDepth = size * 0.20;
  const notchTop = bottom - notchDepth * (1 - distFromCenter);

  return y <= notchTop;
}

function render(size) {
  const SS = 4; // supersampling factor per axis
  const S = size * SS;
  const radius = S * 0.235;

  const acc = new Float64Array(size * size * 4);

  for (let sy = 0; sy < S; sy++) {
    for (let sx = 0; sx < S; sx++) {
      const px = Math.floor(sy / SS) * size + Math.floor(sx / SS);
      const base = px * 4;

      if (!inRoundedRect(sx + 0.5, sy + 0.5, S, radius)) continue;

      // Vertical gradient from a lighter top to the accent blue.
      const t = (sy + 0.5) / S;
      let r = 79 + (37 - 79) * t;
      let g = 131 + (99 - 131) * t;
      let b = 241 + (235 - 241) * t;

      if (inRibbon(sx + 0.5, sy + 0.5, S)) {
        r = 255; g = 255; b = 255;
      }

      acc[base] += r;
      acc[base + 1] += g;
      acc[base + 2] += b;
      acc[base + 3] += 255;
    }
  }

  const rgba = Buffer.alloc(size * size * 4);
  const samples = SS * SS;

  for (let i = 0; i < size * size; i++) {
    const a = acc[i * 4 + 3] / samples; // 0..255 coverage
    if (a <= 0) continue;
    // Un-premultiply: acc holds colour summed only over covered subpixels, so
    // divide by the covered count rather than by all samples.
    const covered = a / 255 * samples;
    rgba[i * 4] = Math.round(acc[i * 4] / covered);
    rgba[i * 4 + 1] = Math.round(acc[i * 4 + 1] / covered);
    rgba[i * 4 + 2] = Math.round(acc[i * 4 + 2] / covered);
    rgba[i * 4 + 3] = Math.round(a);
  }

  return encodePng(size, size, rgba);
}

const SIZES = [16, 32, 48, 128];

/** Writes icon-16.png … icon-128.png into `dir`. Returns the written paths. */
function writeIcons(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const size of SIZES) {
    const file = path.join(dir, 'icon-' + size + '.png');
    fs.writeFileSync(file, render(size));
    written.push(file);
  }
  return written;
}

module.exports = { writeIcons, render, encodePng, SIZES };

if (require.main === module) {
  const out = process.argv[2] || path.join(__dirname, '..', 'extension', 'icons');
  const files = writeIcons(out);
  console.log('wrote ' + files.length + ' icons to ' + out);
}
