import zlib from 'node:zlib';
import type { Rect } from '../protocol/snapshot.js';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Precompute IEEE 802.3 CRC32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/**
 * Sniffs true image MIME type from file header magic bytes (immune to mismatched file extensions,
 * e.g. Firefox BiDi returning lossless PNG bytes for a .webp temp file path).
 */
export function detectImageMimeType(buf: Buffer, fallbackExt = ''): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const ext = fallbackExt.toLowerCase();
  if (ext === '.png' || ext === 'png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg' || ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  return 'image/webp';
}

/**
 * Zero-dependency pure Node.js PNG decoder supporting standard 8-bit
 * RGB, RGBA, Grayscale, Grayscale+Alpha, and Indexed Palette PNGs.
 * 100% immune to target page CSP (img-src 'self') restrictions!
 */
export function decodePngBuffer(buf: Buffer): DecodedPng {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (width=${width}, height=${height}, bitDepth=${bitDepth}, interlace=${interlace})`
    );
  }

  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (bpp === 0) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const unfilt = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const inRowStart = y * (stride + 1);
    const filterType = inflated[inRowStart];
    const outRowStart = y * stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[inRowStart + 1 + x];
      const left = x >= bpp ? unfilt[outRowStart + x - bpp] : 0;
      const up = y > 0 ? unfilt[outRowStart - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? unfilt[outRowStart - stride + x - bpp] : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = raw;
          break;
        case 1:
          recon = (raw + left) & 0xff;
          break;
        case 2:
          recon = (raw + up) & 0xff;
          break;
        case 3:
          recon = (raw + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Invalid PNG filter type ${filterType}`);
      }
      unfilt[outRowStart + x] = recon;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: unfilt };
  }

  const rgba = new Uint8Array(width * height * 4);
  const pixelCount = width * height;
  for (let i = 0; i < pixelCount; i++) {
    const dst = i * 4;
    if (colorType === 2) {
      const src = i * 3;
      rgba[dst] = unfilt[src];
      rgba[dst + 1] = unfilt[src + 1];
      rgba[dst + 2] = unfilt[src + 2];
      rgba[dst + 3] = 255;
    } else if (colorType === 0) {
      const g = unfilt[i];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const g = unfilt[src];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = unfilt[src + 1];
    } else if (colorType === 3 && palette) {
      const idx = unfilt[i];
      rgba[dst] = palette[idx * 3] ?? 0;
      rgba[dst + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[dst + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

/**
 * Encodes an RGBA pixel buffer into a valid lossless PNG Buffer using Node's native zlib.
 */
export function encodePngBuffer(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowBytes = width * 4;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    const outOff = y * (rowBytes + 1);
    raw[outOff] = 0; // Filter type 0 (None)
    const srcOff = y * rowBytes;
    raw.set(rgba.subarray(srcOff, srcOff + rowBytes), outOff + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Crops a lossless PNG Buffer to the clamped bounding rectangle (used for element-level
 * visual baselines and component screenshots across both Chromium CDP and Firefox BiDi).
 */
export function cropPngBuffer(pngBuf: Buffer, rect: Rect): Buffer {
  const decoded = decodePngBuffer(pngBuf);
  const x1 = Math.max(0, Math.min(decoded.width - 1, Math.floor(rect.x)));
  const y1 = Math.max(0, Math.min(decoded.height - 1, Math.floor(rect.y)));
  const x2 = Math.max(x1 + 1, Math.min(decoded.width, Math.ceil(rect.x + rect.width)));
  const y2 = Math.max(y1 + 1, Math.min(decoded.height, Math.ceil(rect.y + rect.height)));
  const w = x2 - x1;
  const h = y2 - y1;

  const outRgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcStart = ((y1 + y) * decoded.width + x1) * 4;
    const dstStart = y * w * 4;
    outRgba.set(decoded.rgba.subarray(srcStart, srcStart + w * 4), dstStart);
  }
  return encodePngBuffer(w, h, outRgba);
}

/**
 * Perceptual YIQ NTSC color difference (Kotsarenko & Ramos, 2010) — mirrors human visual sensitivity
 * to luminance vs chrominance far better than naive Manhattan RGB difference.
 */
function yiqColorDelta(
  rgbaA: Uint8Array,
  rgbaB: Uint8Array,
  idxA: number,
  idxB: number,
  yOnly = false
): number {
  const r = rgbaA[idxA] - rgbaB[idxB];
  const g = rgbaA[idxA + 1] - rgbaB[idxB + 1];
  const b = rgbaA[idxA + 2] - rgbaB[idxB + 2];
  const y = r * 0.29889531 + g * 0.58662247 + b * 0.11448223;
  if (yOnly) return y;
  const i = r * 0.59597799 - g * 0.2741761 - b * 0.32180189;
  const q = r * 0.21147017 - g * 0.52261711 + b * 0.31114694;
  return 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
}

function hasManySiblings(img: DecodedPng, x1: number, y1: number): boolean {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, img.width - 1);
  const y2 = Math.min(y1 + 1, img.height - 1);
  const baseIdx = (y1 * img.width + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;

  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const idx = (y * img.width + x) * 4;
      if (
        img.rgba[baseIdx] === img.rgba[idx] &&
        img.rgba[baseIdx + 1] === img.rgba[idx + 1] &&
        img.rgba[baseIdx + 2] === img.rgba[idx + 2]
      ) {
        zeroes++;
        if (zeroes > 2) return true;
      }
    }
  }
  return false;
}

/**
 * Vysniauskas (2009) anti-aliasing pixel detector:
 * Distinguishes 1px subpixel font smoothing / curve anti-aliasing from genuine UI color/layout changes!
 */
function isAntialiasedPixel(imgA: DecodedPng, x1: number, y1: number, imgB: DecodedPng): boolean {
  const x0 = Math.max(x1 - 1, 0);
  const y0 = Math.max(y1 - 1, 0);
  const x2 = Math.min(x1 + 1, imgA.width - 1);
  const y2 = Math.min(y1 + 1, imgA.height - 1);
  const pos = (y1 * imgA.width + x1) * 4;
  let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
  let min = 0;
  let max = 0;
  let minX = 0;
  let minY = 0;
  let maxX = 0;
  let maxY = 0;

  for (let x = x0; x <= x2; x++) {
    for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const delta = yiqColorDelta(imgA.rgba, imgA.rgba, pos, (y * imgA.width + x) * 4, true);
      if (delta === 0) {
        zeroes++;
        if (zeroes > 2) return false;
      } else if (delta < min) {
        min = delta;
        minX = x;
        minY = y;
      } else if (delta > max) {
        max = delta;
        maxX = x;
        maxY = y;
      }
    }
  }

  // Must sit strictly between a darker neighbor and a brighter neighbor (blended transition pixel!)
  if (min === 0 || max === 0) return false;

  return (
    (hasManySiblings(imgA, minX, minY) && hasManySiblings(imgB, minX, minY)) ||
    (hasManySiblings(imgA, maxX, maxY) && hasManySiblings(imgB, maxX, maxY))
  );
}

export interface NodeVisualDiffOutput {
  width: number;
  height: number;
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  boundingBox?: Rect;
  diffPngBuffer: Buffer;
}

/**
 * Pure Node.js CSP-immune perceptual YIQ + anti-aliasing-aware pixel visual regression diff
 * with optional dynamic region masking. Zero external image libraries.
 */
export function computeNodePngDiff(
  baselinePng: Buffer,
  currentPng: Buffer,
  options?: {
    maskRects?: Rect[];
    colorThreshold?: number;
    ignoreAntialiasing?: boolean;
  }
): NodeVisualDiffOutput {
  const imgA = decodePngBuffer(baselinePng);
  const imgB = decodePngBuffer(currentPng);
  // Map legacy colorThreshold (default 36 / 765) onto YIQ maxDelta (max possible YIQ distance = 35215)
  const normRatio = Math.max(0.01, Math.min(1, (options?.colorThreshold ?? 36) / 360));
  const maxYiqDelta = 35215 * normRatio * normRatio;
  const ignoreAA = options?.ignoreAntialiasing !== false;

  const w = Math.max(1, Math.min(imgA.width, imgB.width));
  const h = Math.max(1, Math.min(imgA.height, imgB.height));
  const masks = (options?.maskRects ?? []).map((r) => ({
    x1: Math.max(0, Math.floor(r.x)),
    y1: Math.max(0, Math.floor(r.y)),
    x2: Math.min(w, Math.ceil(r.x + r.width)),
    y2: Math.min(h, Math.ceil(r.y + r.height)),
  }));

  const isMasked = (x: number, y: number): boolean => {
    for (let i = 0; i < masks.length; i++) {
      const m = masks[i];
      if (x >= m.x1 && x < m.x2 && y >= m.y1 && y < m.y2) return true;
    }
    return false;
  };

  const outRgba = new Uint8Array(w * h * 4);
  let diffPixels = 0;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < h; y++) {
    const rowA = y * imgA.width * 4;
    const rowB = y * imgB.width * 4;
    const rowOut = y * w * 4;
    for (let x = 0; x < w; x++) {
      const iA = rowA + x * 4;
      const iB = rowB + x * 4;
      const iOut = rowOut + x * 4;

      if (masks.length > 0 && isMasked(x, y)) {
        const stripe = ((x + y) & 7) < 3;
        outRgba[iOut] = stripe ? 148 : 203;
        outRgba[iOut + 1] = stripe ? 163 : 213;
        outRgba[iOut + 2] = stripe ? 184 : 225;
        outRgba[iOut + 3] = 255;
        continue;
      }

      const delta = yiqColorDelta(imgA.rgba, imgB.rgba, iA, iB, false);

      if (delta > maxYiqDelta) {
        if (ignoreAA && (isAntialiasedPixel(imgA, x, y, imgB) || isAntialiasedPixel(imgB, x, y, imgA))) {
          // Soft amber tint for ignored anti-aliasing edge pixels
          outRgba[iOut] = 253;
          outRgba[iOut + 1] = 230;
          outRgba[iOut + 2] = 138;
          outRgba[iOut + 3] = 255;
        } else {
          diffPixels++;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
          outRgba[iOut] = 255;
          outRgba[iOut + 1] = 30;
          outRgba[iOut + 2] = 86;
          outRgba[iOut + 3] = 255;
        }
      } else {
        outRgba[iOut] = Math.round(imgB.rgba[iB] * 0.45 + 245 * 0.55);
        outRgba[iOut + 1] = Math.round(imgB.rgba[iB + 1] * 0.45 + 247 * 0.55);
        outRgba[iOut + 2] = Math.round(imgB.rgba[iB + 2] * 0.45 + 250 * 0.55);
        outRgba[iOut + 3] = 255;
      }
    }
  }

  let boundingBox: Rect | undefined;
  if (maxX >= minX && maxY >= minY) {
    boundingBox = {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
    };
    const bx1 = Math.max(0, boundingBox.x - 3);
    const by1 = Math.max(0, boundingBox.y - 3);
    const bx2 = Math.min(w - 1, boundingBox.x + boundingBox.width + 2);
    const by2 = Math.min(h - 1, boundingBox.y + boundingBox.height + 2);

    const plotRed = (px: number, py: number) => {
      const idx = (py * w + px) * 4;
      outRgba[idx] = 220;
      outRgba[idx + 1] = 38;
      outRgba[idx + 2] = 38;
      outRgba[idx + 3] = 255;
    };

    for (let px = bx1; px <= bx2; px++) {
      plotRed(px, by1);
      if (by1 + 1 <= by2) plotRed(px, by1 + 1);
      plotRed(px, by2);
      if (by2 - 1 >= by1) plotRed(px, by2 - 1);
    }
    for (let py = by1; py <= by2; py++) {
      plotRed(bx1, py);
      if (bx1 + 1 <= bx2) plotRed(bx1 + 1, py);
      plotRed(bx2, py);
      if (bx2 - 1 >= bx1) plotRed(bx2 - 1, py);
    }
  }

  const maxTotalPixels = Math.max(imgA.width * imgA.height, imgB.width * imgB.height, 1);
  const sizeMismatchPixels = Math.max(0, maxTotalPixels - w * h);
  const totalDiffPixels = diffPixels + sizeMismatchPixels;
  const diffPercent = Math.round((totalDiffPixels / maxTotalPixels) * 10000) / 100;

  return {
    width: w,
    height: h,
    diffPixels: totalDiffPixels,
    totalPixels: maxTotalPixels,
    diffPercent,
    boundingBox,
    diffPngBuffer: encodePngBuffer(w, h, outRgba),
  };
}
