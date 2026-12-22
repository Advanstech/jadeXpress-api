import sharp from '../../common/utils/sharp';

/** Crop rectangle in normalised (0–1) image coordinates — what the phone's
 *  framing canvas sends. The product is whatever the user left inside it. */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CutoutOptions {
  crop?: CropRect;
  /** Side of the transparent square the cut-out is centred on. */
  canvas?: number;
}

export interface CutoutResult {
  buffer: Buffer;
  width: number;
  height: number;
  /** False when the photo had no plain backdrop to remove — the enhanced
   *  rectangular photo is returned instead so the client can ask for a retake. */
  transparent: boolean;
  /** Share of pixels that were identified as backdrop. */
  removedRatio: number;
  /** Separate islands the cut-out left behind. More than one means the scene
   *  held other objects, not that the product was cut cleanly out of paper. */
  fragments: number;
  /** 'low' means the removal reached into the middle of the frame, or left the
   *  card in pieces — the shot needs a plainer backdrop to be trustworthy. */
  confidence: 'high' | 'low';
}

const PROCESS_MAX = 1400;
const DEFAULT_CANVAS = 1024;
/** The cut-out fills this share of the canvas, like the existing pack shots. */
const FILL = 0.84;
/** Colour distance (RGB Euclidean, 0–441) still counted as backdrop. */
const BACKDROP_TOLERANCE = 64;
/** Low-chroma pixels darker than the backdrop are shadow, not product — but
 *  only on light backdrops, where shadows are what a phone actually sees. */
const SHADOW_CHROMA_MAX = 30;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Median per channel — robust when the product touches part of the frame. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Backdrop mask for a photo of a product on a plain surface: seeded from the
 * picture's border and grown inward, so a product touching the frame is kept
 * and a gradient backdrop is still removed. Islands smaller than a speck are
 * dropped with the backdrop, and the caller is told how many pieces survived.
 * Alpha is then eroded by a pixel and blurred to shed the light fringe the
 * backdrop leaves on the edges.
 */
export function buildBackdropAlpha(rgba: Uint8Array, width: number, height: number): {
  alpha: Uint8Array;
  removedRatio: number;
  centreRemovedRatio: number;
  fragments: number;
} {
  const n = width * height;
  const frame = 2;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

  const border = (i: number) => {
    const p = i * 4;
    if (rgba[p + 3] < 40) return;
    rs.push(rgba[p]);
    gs.push(rgba[p + 1]);
    bs.push(rgba[p + 2]);
  };
  for (let y = 0; y < frame; y++) {
    for (let x = 0; x < width; x++) {
      border(y * width + x);
      border((height - 1 - y) * width + x);
    }
  }
  for (let x = 0; x < frame; x++) {
    for (let y = 0; y < height; y++) {
      border(y * width + x);
      border(y * width + (width - 1 - x));
    }
  }
  const bgR = rs.length ? median(rs) : 255;
  const bgG = gs.length ? median(gs) : 255;
  const bgB = bs.length ? median(bs) : 255;
  const bgLum = lum(bgR, bgG, bgB);
  const lightBackdrop = bgLum > 110;
  const tolSq = BACKDROP_TOLERANCE * BACKDROP_TOLERANCE;

  const isBackdrop = (i: number) => {
    const p = i * 4;
    if (rgba[p + 3] < 40) return true;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const dr = r - bgR;
    const dg = g - bgG;
    const db = b - bgB;
    const dSq = dr * dr + dg * dg + db * db;
    if (dSq <= tolSq) return true;
    if (lightBackdrop) {
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const l = lum(r, g, b);
      if (max - min < SHADOW_CHROMA_MAX && l >= bgLum * 0.55 && l <= bgLum + BACKDROP_TOLERANCE) {
        return true;
      }
    }
    return false;
  };

  // A light product on a light backdrop is within colour tolerance of it, so
  // colour alone would eat the product. The silhouette is still the strongest
  // edge in the picture: grow the backdrop up to (but not across) any edge that
  // stands out from the backdrop's own sensor noise.
  const grad = new Uint16Array(n);
  const lumAt = (i: number) => lum(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  const borderGrad: number[] = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = Math.abs(lumAt(i + 1) - lumAt(i - 1));
      const gy = Math.abs(lumAt(i + width) - lumAt(i - width));
      const g = Math.max(gx, gy);
      grad[i] = g;
      if (x < 4 || y < 4 || x >= width - 4 || y >= height - 4) borderGrad.push(g);
    }
  }
  const edgeBarrier = Math.max(10, borderGrad.length ? median(borderGrad) * 3 + 6 : 10);

  const mask = new Uint8Array(n); // 1 = backdrop
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  let removed = 0;
  const seed = (i: number) => {
    if (mask[i] || !isBackdrop(i)) return;
    if (grad[i] > edgeBarrier) return;
    mask[i] = 1;
    removed++;
    queue[tail++] = i;
  };
  for (let x = 0; x < width; x++) {
    seed(x);
    seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    seed(y * width);
    seed(y * width + width - 1);
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % width;
    if (x > 0) seed(i - 1);
    if (x < width - 1) seed(i + 1);
    if (i >= width) seed(i - width);
    if (i + width < n) seed(i + width);
  }

  // The barrier stops a pixel or two short of the silhouette, which would leave
  // a pale rim of backdrop around the product. Peel that rim: foreground pixels
  // touching the backdrop whose colour still says "backdrop" go with it.
  for (let pass = 0; pass < 3; pass++) {
    const peel: number[] = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (mask[i]) continue;
        const touchesBackdrop =
          (x > 0 && mask[i - 1]) ||
          (x < width - 1 && mask[i + 1]) ||
          (y > 0 && mask[i - width]) ||
          (y < height - 1 && mask[i + width]);
        if (touchesBackdrop && isBackdrop(i)) peel.push(i);
      }
    }
    if (!peel.length) break;
    for (const i of peel) {
      mask[i] = 1;
      removed++;
    }
  }

  // A product is one object. Label the islands the removal left behind: specks
  // are backdrop noise and go with it, while several real pieces mean the photo
  // showed a cluttered surface rather than a thing on plain paper.
  const minFragment = Math.max(64, Math.round(n * 0.0025));
  const labels = new Int32Array(n);
  const sizes: number[] = [0];
  const stack = new Int32Array(n);
  let islandCount = 0;
  for (let start = 0; start < n; start++) {
    if (labels[start] || mask[start]) continue;
    islandCount++;
    labels[start] = islandCount;
    let top = 0;
    stack[top++] = start;
    let size = 0;
    while (top > 0) {
      const i = stack[--top];
      size++;
      const col = i % width;
      for (const j of [
        i - 1,
        i + 1,
        i - width,
        i + width,
        i - width - 1,
        i - width + 1,
        i + width - 1,
        i + width + 1,
      ]) {
        if (j < 0 || j >= n || mask[j] || labels[j]) continue;
        // Guard the row wrap that a flat index cannot see.
        if (Math.abs((j % width) - col) > 1) continue;
        labels[j] = islandCount;
        stack[top++] = j;
      }
    }
    sizes[islandCount] = size;
  }
  const isSpeck = new Uint8Array(islandCount + 1);
  let fragments = 0;
  for (let id = 1; id <= islandCount; id++) {
    if (sizes[id] >= minFragment) fragments++;
    else isSpeck[id] = 1;
  }
  if (fragments < islandCount) {
    for (let i = 0; i < n; i++) {
      if (isSpeck[labels[i]]) {
        mask[i] = 1;
        removed++;
      }
    }
  }

  // Hard mask → soft alpha: erode one pixel (kills the backdrop fringe), then
  // average the 3×3 neighbourhood so the edge reads as anti-aliased.
  const hard = new Uint8Array(n);
  for (let i = 0; i < n; i++) hard[i] = mask[i] ? 0 : 255;
  const eroded = new Uint8Array(n);
  const blurred = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let min = 255;
      let sum = 0;
      let count = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const v = hard[yy * width + xx];
          if (v < min) min = v;
          sum += v;
          count++;
        }
      }
      eroded[i] = min;
      blurred[i] = sum / count;
    }
  }
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const e = eroded[i];
    alpha[i] = e === 255 ? 255 : e === 0 ? 0 : Math.round(blurred[i]);
  }

  // Sanity check: a product fills the middle of the frame. If the backdrop ate
  // most of the centre, the barrier failed and the result is not trustworthy.
  let centreTotal = 0;
  let centreRemoved = 0;
  for (let y = Math.floor(height * 0.38); y < Math.ceil(height * 0.62); y++) {
    for (let x = Math.floor(width * 0.38); x < Math.ceil(width * 0.62); x++) {
      centreTotal++;
      if (mask[y * width + x]) centreRemoved++;
    }
  }

  return {
    alpha,
    removedRatio: removed / n,
    centreRemovedRatio: centreTotal ? centreRemoved / centreTotal : 0,
    fragments,
  };
}

function normaliseCrop(crop: CropRect | undefined, width: number, height: number) {
  if (!crop) return null;
  const w = Math.round(clamp01(crop.width) * width);
  const h = Math.round(clamp01(crop.height) * height);
  if (w < 16 || h < 16) return null;
  const left = Math.round(clamp01(crop.x) * width);
  const top = Math.round(clamp01(crop.y) * height);
  return {
    left: Math.min(left, Math.max(0, width - w)),
    top: Math.min(top, Math.max(0, height - h)),
    width: Math.min(w, width),
    height: Math.min(h, height),
  };
}

/**
 * Turn a phone photo into a catalogue pack shot: crop to the framing square,
 * remove the plain backdrop (keeping soft edges, dropping shadows), lift
 * contrast/colour/sharpness, and centre the cut-out on a transparent square
 * the same size as the existing `/products/*.png` cards.
 */
export async function cutoutProductPhoto(input: Buffer, options: CutoutOptions = {}): Promise<CutoutResult> {
  const canvas = options.canvas ?? DEFAULT_CANVAS;
  // Materialise the EXIF rotation first so the crop rectangle the phone drew
  // on what it displayed lines up with the pixels sharp extracts.
  const oriented = await sharp(input).rotate().jpeg({ quality: 95 }).toBuffer({ resolveWithObject: true });
  let image = sharp(oriented.data);
  const crop = normaliseCrop(options.crop, oriented.info.width, oriented.info.height);
  if (crop) image = image.extract(crop);
  image = image.resize(PROCESS_MAX, PROCESS_MAX, { fit: 'inside', withoutEnlargement: true });

  const { data: rgba, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const { alpha, removedRatio, centreRemovedRatio, fragments } = buildBackdropAlpha(rgba, width, height);

  // Nothing recognisable to strip: hand back the enhanced photo as-is so the
  // client can show it and ask for a plainer backdrop rather than fail.
  const transparent = removedRatio > 0.02 && removedRatio < 0.985;
  const confidence: CutoutResult['confidence'] =
    transparent && centreRemovedRatio < 0.6 && fragments <= 1 ? 'high' : 'low';

  if (!transparent) {
    const enhanced = await enhance(rgba, width, 0, 0, width, height, null);
    const buffer = await sharp(enhanced, { raw: { width, height, channels: 4 } })
      .flatten({ background: '#ffffff' })
      .resize(canvas, canvas, { fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: true, quality: 90 })
      .toBuffer();
    return { buffer, width: canvas, height: canvas, transparent, removedRatio, fragments, confidence };
  }

  // Trim to the product, with a little air around it.
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error('Cut-out is empty');
  const margin = Math.round(Math.max(maxX - minX, maxY - minY) * 0.04);
  const left = Math.max(0, minX - margin);
  const top = Math.max(0, minY - margin);
  const right = Math.min(width - 1, maxX + margin);
  const bottom = Math.min(height - 1, maxY + margin);

  const cut = await enhance(rgba, width, left, top, right - left + 1, bottom - top + 1, alpha);
  const cutWidth = right - left + 1;
  const cutHeight = bottom - top + 1;

  // Fit the cut-out onto the transparent canvas, centred, like the pack shots.
  const scale = (canvas * FILL) / Math.max(cutWidth, cutHeight);
  const fittedW = Math.max(1, Math.round(cutWidth * scale));
  const fittedH = Math.max(1, Math.round(cutHeight * scale));
  const fitted = await sharp(cut, { raw: { width: cutWidth, height: cutHeight, channels: 4 } })
    .resize(fittedW, fittedH, { fit: 'fill' })
    .png()
    .toBuffer();
  const padX = Math.max(0, Math.floor((canvas - fittedW) / 2));
  const padY = Math.max(0, Math.floor((canvas - fittedH) / 2));
  const buffer = await sharp(fitted)
    .extend({
      left: padX,
      right: Math.max(0, canvas - fittedW - padX),
      top: padY,
      bottom: Math.max(0, canvas - fittedH - padY),
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9, palette: true, quality: 90, effort: 8 })
    .toBuffer();

  return { buffer, width: canvas, height: canvas, transparent, removedRatio, fragments, confidence };
}

/** Contrast/colour/sharpness lift on the RGB channels; alpha is carried through. */
async function enhance(
  rgba: Uint8Array,
  stride: number,
  left: number,
  top: number,
  width: number,
  height: number,
  alpha: Uint8Array | null,
): Promise<Buffer> {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = ((top + y) * stride + (left + x)) * 4;
      const dst = (y * width + x) * 3;
      rgb[dst] = rgba[src];
      rgb[dst + 1] = rgba[src + 1];
      rgb[dst + 2] = rgba[src + 2];
    }
  }
  const { data: lifted } = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .normalise({ lower: 1, upper: 99 })
    .modulate({ saturation: 1.06 })
    .sharpen({ sigma: 0.6 })
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = lifted[i * 3];
    out[i * 4 + 1] = lifted[i * 3 + 1];
    out[i * 4 + 2] = lifted[i * 3 + 2];
    out[i * 4 + 3] = alpha ? alpha[(top + Math.floor(i / width)) * stride + (left + (i % width))] : 255;
  }
  return out;
}
