import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const work = path.dirname(fileURLToPath(import.meta.url));
const out = path.dirname(work);
const readJSON = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
const { selected_without_viewing: selected } = await readJSON(path.join(out, 'sample-lock.json'));
const frozen = await readJSON(path.join(out, 'candidates', 'SHA256.json'));
assert.ok(Array.isArray(selected) && selected.length > 0);
const browser = await chromium.launch({
  channel: 'msedge',
  args: ['--enable-unsafe-swiftshader', '--disable-background-timer-throttling'],
});
const captured = [];
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:4320/');
  const frame = page.frameLocator('#avatar');
  const toggle = frame.locator('#hand-detail');
  const canvas = frame.locator('canvas');
  const slider = page.locator('#time');
  const button = page.locator('#play');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  await toggle.evaluate(e => { e.style.visibility = 'hidden'; });

  for (const { id } of selected) {
    assert.match(id, /^[a-z0-9-]+$/);
    const file = path.join(out, 'candidates', id + '.json');
    const sourceFolder = path.join(work, 'source', id);
    const source = await readJSON(path.join(sourceFolder, 'source.json'));
    const buffer = await fs.readFile(file);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    assert.equal(sha256, frozen.files[path.relative(process.cwd(), file).split(path.sep).join('/')]);
    const recording = frozen.recordings.find(item => item.id === id);
    assert.equal(recording?.frames, source.count);
    const sourceCaptureHash = createHash('sha256');
    const sourceConversionHash = createHash('sha256');
    for (let i = 0; i < source.count; i++) {
      const jpg = await fs.readFile(path.join(sourceFolder, 'frame' + String(i).padStart(3, '0') + '.jpg'));
      sourceCaptureHash.update(jpg);
      sourceConversionHash.update(createHash('sha256').update(jpg).digest());
    }
    assert.equal(sourceCaptureHash.digest('hex'), source.frame_sequence_sha256);
    assert.equal(sourceConversionHash.digest('hex'), recording.source_frame_sequence_sha256);
    const clip = JSON.parse(buffer.toString('utf8'));
    assert.ok(['unreviewed_preview','ai_repair_candidate'].includes(clip.reviewStatus));
    assert.equal(clip.fps, 20);
    assert.equal(clip.frames.length, source.count);
    if (source.fps !== undefined) assert.equal(source.fps, clip.fps);

    const dest = path.join(work, 'avatar', id);
    await fs.mkdir(dest, { recursive: true });
    await page.locator('#clip-file').setInputFiles({ name: path.basename(file), mimeType: 'application/json', buffer });
    await page.waitForFunction(name => document.querySelector('#clip-name').textContent === name
      && !document.querySelector('#play').disabled, path.basename(file));
    assert.equal(await slider.getAttribute('max'), String(source.count - 1));
    await button.click();
    await page.waitForFunction(() => {
      const control = document.querySelector('#time');
      return control.value === control.max && document.querySelector('#play').textContent === '播放';
    }, undefined, { timeout: 10000 + source.count * 50 });

    for (let i = 0; i < source.count; i++) {
      const tag = String(i).padStart(3, '0');
      await slider.evaluate((e, index) => {
        e.value = index;
        e.dispatchEvent(new Event('input'));
      }, i);
      await canvas.evaluate(() => new Promise(resolve => {
        setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 42);
      }));
      assert.equal(await slider.inputValue(), String(i));
      await canvas.screenshot({ path: path.join(dest, tag + '.png') });
    }
    assert.equal(await page.locator('#frame').innerText(), source.count + ' / ' + source.count + ' 帧');
    assert.match(await page.locator('#status').innerText(), /^已载入/);
    assert.deepEqual(errors, []);
    captured.push({ id, fps: clip.fps, frames: source.count, sha256 });
    console.log(id, source.count, 'frames captured after real UI playback');
  }
  await fs.writeFile(path.join(work, 'capture.json'), JSON.stringify(captured, null, 2) + '\n');
} finally {
  await browser.close();
}


