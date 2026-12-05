import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const [batch, ...slugs] = process.argv.slice(2);
const work = path.join(batch, '.work');
const digest = b => createHash('sha256').update(b).digest('hex');
async function replaceFile(file, bytes) {
  const pending = file + '.pending';
  await fs.writeFile(pending, bytes);
  await fs.rename(pending, file);
}
const browser = await chromium.launch({ channel: 'msedge', args: ['--enable-unsafe-swiftshader'] });
try {
  const pages = await Promise.all(Array.from({ length: 2 }, async () => {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:4320/avatar/index.html?export=1');
    await page.waitForFunction(() => typeof window.captureLandmarkFrames === 'function');
    return page;
  }));
  const queue = slugs.slice();
  await Promise.all(pages.map(async page => {
    while (queue.length) {
      const slug = queue.shift();
      assert.match(slug, /^[a-z0-9-]+$/);
      const sourceDir = path.join(work, 'source', slug);
      const source = JSON.parse(await fs.readFile(path.join(sourceDir, 'source.json'), 'utf8'));
      const originalHash = createHash('sha256'), sourceHash = createHash('sha256');
      const motion = await fs.readFile(path.join(batch, 'candidates', slug + '.json'));
      const clip = JSON.parse(motion);
      assert.equal(clip.frames.length, source.count);
      assert.equal(clip.fps, 20);
      for (let index = 0; index < source.count; index++) {
        const jpeg = await fs.readFile(path.join(sourceDir, 'frame' + String(index).padStart(3, '0') + '.jpg'));
        originalHash.update(jpeg);
        sourceHash.update(Buffer.from(digest(jpeg), 'hex'));
      }
      assert.equal(originalHash.digest('hex'), source.frame_sequence_sha256);
      const folder = path.join(work, 'avatar', slug);
      await fs.mkdir(folder, { recursive: true });
      for (let start = 0; start < source.count; start += 24) {
        const indices = Array.from({ length: Math.min(source.count - start, 24) }, (_, j) => start + j);
        const images = await page.evaluate(({ clip, indices }) => window.captureLandmarkFrames(clip, indices), { clip, indices });
        await Promise.all(images.map((data, i) =>
          replaceFile(path.join(folder, String(indices[i]).padStart(3, '0') + '.jpg'), Buffer.from(data, 'base64'))));
      }
      await replaceFile(path.join(folder, 'capture.json'), JSON.stringify({
        id: slug, frames: source.count, fps: clip.fps, sha256: digest(motion), source_sha256: sourceHash.digest('hex'),
      }));
      console.log('CAPTURED', slug, source.count);
    }
  }));
} finally {
  await browser.close();
}
