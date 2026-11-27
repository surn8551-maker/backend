import { describe, expect, it } from 'vitest';
import { extractCloudinaryPublicId, sniffImage } from './uploads';

describe('sniffImage', () => {
  it('recognises real JPEG, PNG and WebP bytes', () => {
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('jpg');
    expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBe('png');
    expect(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))).toBe('webp');
  });
  it('rejects SVG, HTML and other files whatever their name', () => {
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(sniffImage(Buffer.from('<html></html>'))).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a......'))).toBeNull();
  });
});

describe('extractCloudinaryPublicId', () => {
  it('extracts public_id for owned Cloudinary URLs with or without version segment', () => {
    expect(
      extractCloudinaryPublicId(
        'https://res.cloudinary.com/demo-cloud/image/upload/v1732000000/lakhan-food-corner/menu/paneer_123.webp',
        'demo-cloud',
        'lakhan-food-corner/menu',
      ),
    ).toBe('lakhan-food-corner/menu/paneer_123');
    expect(
      extractCloudinaryPublicId(
        'https://res.cloudinary.com/demo-cloud/image/upload/lakhan-food-corner/menu/chai.jpg',
        'demo-cloud',
        'lakhan-food-corner/menu',
      ),
    ).toBe('lakhan-food-corner/menu/chai');
  });

  it('ignores external, local, or other-cloud URLs', () => {
    expect(extractCloudinaryPublicId('/api/uploads/abc.webp', 'demo-cloud', 'lakhan-food-corner/menu')).toBeNull();
    expect(extractCloudinaryPublicId('https://res.cloudinary.com/other-cloud/image/upload/lakhan-food-corner/menu/chai.jpg', 'demo-cloud', 'lakhan-food-corner/menu')).toBeNull();
    expect(extractCloudinaryPublicId('https://example.com/photo.jpg', 'demo-cloud', 'lakhan-food-corner/menu')).toBeNull();
  });
});
