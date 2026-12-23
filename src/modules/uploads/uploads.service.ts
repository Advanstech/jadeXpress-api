import { Injectable, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';
import sharp from '../../common/utils/sharp';
import { cutoutProductPhoto, type CropRect } from './product-cutout';

interface CutoutMetaSource {
  transparent: boolean;
  confidence: 'high' | 'low';
  removedRatio: number;
  fragments: number;
  width: number;
  height: number;
  buffer: Buffer;
}

/** What the client needs to know about a processed pack shot. */
function cutoutMeta(cutout: CutoutMetaSource) {
  return {
    transparent: cutout.transparent,
    confidence: cutout.confidence,
    removedRatio: Number(cutout.removedRatio.toFixed(3)),
    fragments: cutout.fragments,
    width: cutout.width,
    height: cutout.height,
    // Real size of the PNG that was stored — the app shows it beside the
    // review so a heavy shot can be retaken before it is saved to the product.
    kb: Math.max(1, Math.round(cutout.buffer.length / 1024)),
  };
}

@Injectable()
export class UploadsService {
  private cloudinaryConfigured = false;

  constructor(private readonly config: ConfigService) {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (cloudName && apiKey && apiSecret) {
      cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret });
      this.cloudinaryConfigured = true;
    }
  }

  isCloudinaryConfigured() {
    return this.cloudinaryConfigured;
  }

  /** Split a data URL into its mime type and raw base64 payload. */
  private decode(input: string): { mimeType: string; base64: string } {
    if (!input.startsWith('data:')) return { mimeType: 'image/jpeg', base64: input };
    const parts = input.split(';base64,');
    if (parts.length !== 2) throw new BadRequestException('Expected a base64 image or a data URL');
    return { mimeType: parts[0].replace('data:', ''), base64: parts[1] };
  }

  /**
   * Turn a phone photo into a catalogue pack shot: the framing crop is applied,
   * the plain backdrop is removed, the picture is enhanced and the cut-out is
   * centred on a transparent square — the same shape as `/products/*.png`.
   */
  async uploadProductPhoto(
    base64OrDataUrl: string,
    options: { folder?: string; crop?: CropRect } = {},
  ): Promise<{
    url: string;
    provider: string;
    transparent: boolean;
    confidence: 'high' | 'low';
    removedRatio: number;
    fragments: number;
    width: number;
    height: number;
    kb: number;
  }> {
    const { mimeType, base64 } = this.decode(base64OrDataUrl);
    if (!mimeType.startsWith('image/')) {
      throw new BadRequestException(`Unsupported file type: ${mimeType}`);
    }
    const folder = options.folder ?? 'products';

    let cutout;
    try {
      cutout = await cutoutProductPhoto(Buffer.from(base64, 'base64'), { crop: options.crop });
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('That file is not a readable image');
    }

    const dataUrl = `data:image/png;base64,${cutout.buffer.toString('base64')}`;
    if (this.cloudinaryConfigured) {
      try {
        // PNG (not `fetch_format: auto`) so the alpha channel survives delivery.
        const result = await cloudinary.uploader.upload(dataUrl, {
          folder: `jadexpress/${folder}`,
          resource_type: 'image',
          transformation: [{ fetch_format: 'png' }],
        });
        return { url: result.secure_url, provider: 'cloudinary', ...cutoutMeta(cutout) };
      } catch (err: any) {
        console.warn('[UPLOADS] Cloudinary product-photo upload failed, storing inline:', err?.message);
      }
    }
    return { url: dataUrl, provider: 'local-base64', ...cutoutMeta(cutout) };
  }

  /**
   * Upload an image to Cloudinary (or return compressed base64 as fallback).
   * Accepts a base64 data URL or raw base64 string.
   */
  async uploadImage(base64OrDataUrl: string, folder = 'products'): Promise<{ url: string; provider: string }> {
    // Extract raw base64 + mime type from data URL
    const { mimeType, base64: rawBase64 } = this.decode(base64OrDataUrl);
    const buffer = Buffer.from(rawBase64, 'base64');

    // PDFs (scanned invoices) can't go through sharp — upload raw.
    if (mimeType === 'application/pdf') {
      if (this.cloudinaryConfigured) {
        try {
          const result = await cloudinary.uploader.upload(
            `data:application/pdf;base64,${rawBase64}`,
            { folder: `jadexpress/${folder}`, resource_type: 'auto' },
          );
          return { url: result.secure_url, provider: 'cloudinary' };
        } catch (err: any) {
          console.warn('[UPLOADS] Cloudinary PDF upload failed:', err?.message);
        }
      }
      return { url: `data:application/pdf;base64,${rawBase64}`, provider: 'local-base64' };
    }

    if (!mimeType.startsWith('image/')) {
      throw new BadRequestException(`Unsupported file type: ${mimeType}`);
    }

    // Compress with sharp: max 800px, JPEG quality 85
    let compressed: Buffer;
    try {
      compressed = await sharp(buffer)
        .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
    } catch {
      throw new BadRequestException('File is not a valid image');
    }

    if (this.cloudinaryConfigured) {
      try {
        const result = await cloudinary.uploader.upload(
          `data:image/jpeg;base64,${compressed.toString('base64')}`,
          {
            folder: `jadexpress/${folder}`,
            resource_type: 'image',
            transformation: [{ quality: 'auto', fetch_format: 'auto' }],
          },
        );
        return { url: result.secure_url, provider: 'cloudinary' };
      } catch (err: any) {
        console.warn('[UPLOADS] Cloudinary upload failed, falling back to compressed base64:', err?.message);
      }
    }

    // Fallback: return compressed base64 data URL (much smaller than original)
    return {
      url: `data:image/jpeg;base64,${compressed.toString('base64')}`,
      provider: 'local-base64',
    };
  }

  /**
   * Compress an image buffer with sharp (used by cleanup script).
   */
  async compressBuffer(buffer: Buffer, maxDim = 600): Promise<Buffer> {
    return sharp(buffer)
      .resize(maxDim, maxDim, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
  }
}
