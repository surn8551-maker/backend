import {
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  OnModuleInit,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SkipThrottle } from '@nestjs/throttler';
import { v2 as cloudinary } from 'cloudinary';
import type { Response } from 'express';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { memoryStorage } from 'multer';
import { CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { AuditService } from '../../common/audit.service';
import { appError } from '../../common/errors';
import { config } from '../../config';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const NAME_RE = /^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/;
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const;

/** Detect the real image type from the file's first bytes (never trust the name or browser-sent type). */
export function sniffImage(b: Buffer): keyof typeof TYPES | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Extract Cloudinary public_id when `url` belongs to our configured cloud and folder; otherwise null. */
export function extractCloudinaryPublicId(url: string | null | undefined, cloudName: string | undefined, folder: string): string | null {
  if (!url || !cloudName) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') return null;
  const prefix = `/${cloudName}/image/upload/`;
  if (!parsed.pathname.startsWith(prefix)) return null;
  let rest = parsed.pathname.slice(prefix.length);
  rest = rest.replace(/^v\d+\//, '');
  const cleanFolder = folder.replace(/^\/+|\/+$/g, '');
  if (cleanFolder && !rest.startsWith(`${cleanFolder}/`)) return null;
  const withoutExt = rest.replace(/\.[a-zA-Z0-9]+$/, '');
  return withoutExt || null;
}

@Injectable()
export class UploadsService implements OnModuleInit {
  private readonly log = new Logger('Uploads');
  readonly dir = isAbsolute(config.UPLOAD_DIR) ? config.UPLOAD_DIR : resolve(process.cwd(), config.UPLOAD_DIR);
  readonly cloudinaryEnabled = Boolean(config.CLOUDINARY_CLOUD_NAME && config.CLOUDINARY_API_KEY && config.CLOUDINARY_API_SECRET);

  async onModuleInit() {
    await mkdir(this.dir, { recursive: true });
    if (this.cloudinaryEnabled) {
      cloudinary.config({
        cloud_name: config.CLOUDINARY_CLOUD_NAME,
        api_key: config.CLOUDINARY_API_KEY,
        api_secret: config.CLOUDINARY_API_SECRET,
        secure: true,
      });
      this.log.log(`Menu images configured for Cloudinary folder "${config.CLOUDINARY_FOLDER}"`);
    }
  }

  private uploadToCloudinary(buffer: Buffer, ext: keyof typeof TYPES): Promise<string> {
    return new Promise((resolveUrl, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: config.CLOUDINARY_FOLDER,
          resource_type: 'image',
          format: ext,
          allowed_formats: ['jpg', 'png', 'webp'],
        },
        (err, result) => {
          if (err || !result?.secure_url) {
            reject(err ?? new Error('Cloudinary did not return secure_url'));
            return;
          }
          resolveUrl(result.secure_url);
        },
      );
      stream.end(buffer);
    });
  }

  async saveImage(file: Express.Multer.File | undefined): Promise<string> {
    if (!file) throw appError(400, 'NO_FILE', 'Choose a photo to upload');
    if (file.size > MAX_IMAGE_BYTES) throw appError(413, 'FILE_TOO_LARGE', 'Photo must be 5 MB or smaller');
    const ext = sniffImage(file.buffer);
    if (!ext) throw appError(415, 'UNSUPPORTED_FILE', 'Only JPG, PNG or WebP photos are allowed');
    if (this.cloudinaryEnabled) {
      try {
        return await this.uploadToCloudinary(file.buffer, ext);
      } catch (e) {
        this.log.error(`Cloudinary upload failed: ${(e as Error).message}`);
        throw appError(502, 'UPLOAD_FAILED', 'Could not upload photo right now. Please try again.');
      }
    }
    const name = `${randomBytes(12).toString('base64url')}.${ext}`;
    await writeFile(join(this.dir, name), file.buffer, { flag: 'wx' });
    return `/api/uploads/${name}`;
  }

  /** Remove a previously uploaded photo (local disk or owned Cloudinary asset; ignored for external links). */
  async removeIfOwned(url: string | null | undefined): Promise<void> {
    const localName = url?.startsWith('/api/uploads/') ? url.slice('/api/uploads/'.length) : null;
    if (localName && NAME_RE.test(localName)) {
      await unlink(join(this.dir, localName)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') this.log.warn(`Could not delete ${localName}: ${e.message}`);
      });
      return;
    }
    if (!this.cloudinaryEnabled) return;
    const publicId = extractCloudinaryPublicId(url, config.CLOUDINARY_CLOUD_NAME, config.CLOUDINARY_FOLDER);
    if (!publicId) return;
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true }).catch((e: Error) => {
      this.log.warn(`Could not delete Cloudinary asset ${publicId}: ${e.message}`);
    });
  }
}

@Controller()
export class UploadsController {
  constructor(private readonly uploads: UploadsService, private readonly audit: AuditService) {}

  /** Admin uploads a menu photo; returns the URL to store on the item. */
  @Post('admin/uploads/image')
  @UseGuards(StaffGuard)
  @Perm('menu.manage')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } }))
  async upload(@UploadedFile() file: Express.Multer.File | undefined, @CurrentStaff() s: StaffPrincipal) {
    const url = await this.uploads.saveImage(file);
    await this.audit.log(s.id, 'upload.image', 'Upload', url, { bytes: file?.size ?? 0 });
    return { url };
  }

  /** Public, long-cached: file names are random and never reused (preserves existing local images). */
  @Get('uploads/:name')
  @SkipThrottle()
  serve(@Param('name') name: string, @Res() res: Response) {
    if (!NAME_RE.test(name)) throw appError(404, 'NOT_FOUND', 'Not found');
    const ext = name.split('.').pop() as keyof typeof TYPES;
    res.setHeader('Content-Type', TYPES[ext]);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.sendFile(name, { root: this.uploads.dir, dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ statusCode: 404, code: 'NOT_FOUND', message: 'Not found' });
    });
  }
}

@Module({ providers: [UploadsService], controllers: [UploadsController], exports: [UploadsService] })
export class UploadsModule {}
