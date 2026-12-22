import { Controller, Post, Body, HttpCode, HttpStatus, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { UploadsService } from './uploads.service';
import { Roles } from '../../common/decorators/roles.decorator';
import { z } from 'zod';

// Stays under Fastify's 10MB bodyLimit (see main.ts) so an oversized photo gets
// this readable message instead of a bare 413.
const MAX_BASE64_CHARS = 9 * 1024 * 1024; // ~6.7MB binary — phone photos fit after client-side compression

const UploadImageSchema = z.object({
  base64Image: z.string().min(1).max(MAX_BASE64_CHARS),
  folder: z.string().max(50).optional().default('products'),
});

// Framing square the phone drew over the photo, in normalised coordinates.
const CropSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1),
  })
  .refine((crop) => crop.x + crop.width <= 1.001 && crop.y + crop.height <= 1.001, {
    message: 'Crop rectangle extends past the image',
  });

const ProductPhotoSchema = z.object({
  base64Image: z.string().min(1).max(MAX_BASE64_CHARS),
  folder: z.string().max(50).optional().default('products'),
  crop: CropSchema.optional(),
});

@ApiTags('uploads')
@ApiBearerAuth()
@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post('image')
  @Roles('manager', 'owner', 'stock_officer', 'root')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Upload an image — returns a CDN URL (Cloudinary) or compressed base64 fallback' })
  async uploadImage(@Body() body: z.infer<typeof UploadImageSchema>) {
    const parsed = UploadImageSchema.safeParse(body);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join('; ');
      throw new BadRequestException(
        parsed.error.issues.some((i) => i.code === 'too_big')
          ? 'Image too large — compress or resize before uploading'
          : `Invalid upload: ${msg}`,
      );
    }
    const result = await this.uploadsService.uploadImage(parsed.data.base64Image, parsed.data.folder);
    return { success: true, ...result };
  }

  @Post('product-photo')
  @Roles('manager', 'owner', 'stock_officer', 'root')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Turn a phone photo into a catalogue pack shot — backdrop removed, enhanced, centred on a transparent 1024×1024 PNG',
  })
  async uploadProductPhoto(@Body() body: z.infer<typeof ProductPhotoSchema>) {
    const parsed = ProductPhotoSchema.safeParse(body);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join('; ');
      throw new BadRequestException(
        parsed.error.issues.some((i) => i.code === 'too_big')
          ? 'Photo too large — retake it or send a smaller crop'
          : `Invalid photo: ${msg}`,
      );
    }
    const result = await this.uploadsService.uploadProductPhoto(parsed.data.base64Image, {
      folder: parsed.data.folder,
      crop: parsed.data.crop,
    });
    return { success: true, ...result };
  }
}
