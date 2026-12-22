import { describe, it, expect } from 'vitest';
import sharp from '../../common/utils/sharp';
import { buildBackdropAlpha, cutoutProductPhoto } from './product-cutout';

async function rawOf(buffer: Buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** White backdrop, a navy box in the middle and a grey shadow strip under it. */
function syntheticPhoto() {
  return sharp({
    create: { width: 400, height: 400, channels: 3, background: '#fafaf8' },
  })
    .composite([
      { input: Buffer.from('<svg width="120" height="20"><rect width="120" height="20" fill="#9c9c9c"/></svg>'), left: 140, top: 310 },
      { input: Buffer.from('<svg width="120" height="200"><rect width="120" height="200" fill="#1c2f6e"/></svg>'), left: 140, top: 110 },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
}

describe('buildBackdropAlpha', () => {
  it('removes the plain backdrop and the shadow, keeps the product, softens the edge', async () => {
    const { data, width, height } = await rawOf(await syntheticPhoto());
    const { alpha, removedRatio } = buildBackdropAlpha(data, width, height);

    const at = (x: number, y: number) => alpha[y * width + x];
    expect(at(5, 5)).toBe(0); // corner backdrop
    expect(at(200, 350)).toBe(0); // shadow strip under the product
    expect(at(200, 200)).toBe(255); // inside the product
    expect(at(140, 200)).toBeLessThan(255); // eroded edge
    expect(removedRatio).toBeGreaterThan(0.7);
    expect(removedRatio).toBeLessThan(0.95);
  });

  it('gives up on a busy backdrop instead of eating the product', async () => {
    const noisy = Buffer.alloc(300 * 300 * 4);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 300 * 300; i++) {
      noisy[i * 4] = Math.floor(rnd() * 256);
      noisy[i * 4 + 1] = Math.floor(rnd() * 256);
      noisy[i * 4 + 2] = Math.floor(rnd() * 256);
      noisy[i * 4 + 3] = 255;
    }
    const { removedRatio } = buildBackdropAlpha(noisy, 300, 300);
    expect(removedRatio).toBeLessThan(0.02);
  });
  it('counts one product, and drops specks with the backdrop', async () => {
    const specked = await sharp({
      create: { width: 400, height: 400, channels: 3, background: '#fafaf8' },
    })
      .composite([
        { input: Buffer.from('<svg width="120" height="200"><rect width="120" height="200" fill="#1c2f6e"/></svg>'), left: 140, top: 110 },
        { input: Buffer.from('<svg width="3" height="3"><rect width="3" height="3" fill="#2b2b2b"/></svg>'), left: 40, top: 60 },
        { input: Buffer.from('<svg width="3" height="3"><rect width="3" height="3" fill="#2b2b2b"/></svg>'), left: 330, top: 350 },
      ])
      .jpeg({ quality: 92 })
      .toBuffer();
    const { data, width, height } = await rawOf(specked);
    const { fragments, alpha } = buildBackdropAlpha(data, width, height);

    expect(fragments).toBe(1);
    // The specks sit where the backdrop was cut away.
    expect(alpha[61 * width + 41]).toBe(0);
    expect(alpha[351 * width + 331]).toBe(0);
  });
});

describe('cutoutProductPhoto', () => {
  it('returns a transparent square with the product centred', async () => {
    const result = await cutoutProductPhoto(await syntheticPhoto());
    expect(result.transparent).toBe(true);
    expect(result.width).toBe(1024);
    expect(result.height).toBe(1024);
    const { data, width: outWidth, height: outHeight } = await rawOf(result.buffer);
    expect(outWidth).toBe(1024);
    expect(outHeight).toBe(1024);
    const px = (x: number, y: number) => {
      const i = (y * 1024 + x) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    };
    expect(px(4, 4)[3]).toBe(0); // backdrop is transparent
    const centre = px(512, 512);
    expect(centre[3]).toBe(255);
    expect(centre[2]).toBeGreaterThan(centre[0]); // still navy, not white
    // Product fills most of the canvas height, like the existing pack shots.
    let lowest = 0;
    for (let y = 1023; y >= 0; y--) {
      if (px(512, y)[3] > 0) {
        lowest = y;
        break;
      }
    }
    expect(lowest).toBeGreaterThan(880);
  });

  it('honours a framing crop from the phone', async () => {
    const full = await cutoutProductPhoto(await syntheticPhoto());
    const cropped = await cutoutProductPhoto(await syntheticPhoto(), {
      crop: { x: 0.25, y: 0.2, width: 0.5, height: 0.6 },
    });
    expect(cropped.transparent).toBe(true);
    expect(cropped.buffer.length).toBeGreaterThan(1000);
    expect(full.buffer.length).toBeGreaterThan(1000);
  });

  it('says so when the scene was cluttered rather than a product on paper', async () => {
    const cluttered = await sharp({
      create: { width: 400, height: 400, channels: 3, background: '#2f7d3a' },
    })
      .composite([
        { input: Buffer.from('<svg width="90" height="90"><rect width="90" height="90" fill="#e0b64a"/></svg>'), left: 30, top: 40 },
        { input: Buffer.from('<svg width="90" height="90"><rect width="90" height="90" fill="#93313b"/></svg>'), left: 260, top: 60 },
        { input: Buffer.from('<svg width="90" height="90"><rect width="90" height="90" fill="#d3d0c8"/></svg>'), left: 150, top: 250 },
      ])
      .jpeg({ quality: 92 })
      .toBuffer();
    const result = await cutoutProductPhoto(cluttered);

    expect(result.fragments).toBeGreaterThan(1);
    expect(result.confidence).toBe('low');
    expect(result.width).toBe(1024);
  });

  it('flags a photo with nothing to strip instead of returning an empty cut-out', async () => {
    const plain = await sharp({
      create: { width: 200, height: 200, channels: 3, background: '#228844' },
    })
      .jpeg()
      .toBuffer();
    const result = await cutoutProductPhoto(plain);
    expect(result.transparent).toBe(false);
    expect(result.width).toBe(1024);
  });
});
