import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const MAX_SIZE = 1600;
const CACHE_ENTRIES = 100;
const MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

async function render(file) {
  const ext = path.extname(file).toLowerCase();
  // GIFs are passed through untouched so animations keep working
  if (ext !== '.gif') {
    try {
      // Resizing keeps phones fast; sharp also drops EXIF data such as GPS position
      const data = await sharp(file)
        .rotate()
        .resize({ width: MAX_SIZE, height: MAX_SIZE, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
      return { type: 'image/webp', data };
    } catch (err) {
      console.warn(`Could not resize ${file}, sending the original:`, err.message);
    }
  }
  return { type: MIME[ext] || 'application/octet-stream', data: await fs.readFile(file) };
}

export function createImageSender(quizDir) {
  // Caches promises, so 30 phones asking for the same new image trigger one resize
  const cache = new Map();

  return async function sendImage(res, quizId, relativePath) {
    if (!quizId || !relativePath) return res.sendStatus(404);
    const folder = path.resolve(quizDir, quizId);
    const file = path.resolve(folder, relativePath);
    if (!file.startsWith(folder + path.sep)) return res.sendStatus(404);

    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      return res.sendStatus(404);
    }
    const key = `${file}:${stat.mtimeMs}:${stat.size}`;
    let entry = cache.get(key);
    if (!entry) {
      entry = render(file);
      cache.set(key, entry);
      entry.catch(() => cache.delete(key));
      if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value);
    }
    try {
      const { type, data } = await entry;
      res.set('Cache-Control', 'private, max-age=86400').type(type).send(data);
    } catch (err) {
      console.error(`Image ${file} failed:`, err.message);
      res.sendStatus(500);
    }
  };
}
