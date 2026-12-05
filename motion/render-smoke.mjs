import { readFile, copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { validateMotion } from '../extension/avatar/motion.js';

// Visualize the real checkpoint output saved by smoke.mjs, never a calibration pose.
const trial = process.argv.includes('--trial');
const output = resolve(trial ? 'output/local-pose-trial' : 'output/motion');
await mkdir(output, { recursive: true });
const clip = validateMotion(JSON.parse(await readFile(trial ? 'output/local-pose-trial/book-current.json' : 'output/model-quality/book-absolute.json', 'utf8')));
const browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER || (trial ? resolve(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1228/chrome-win64/chrome.exe') : 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'), headless: true });
const context = await browser.newContext({ viewport: { width: 720, height: 540 }, recordVideo: { dir: resolve(output, 'recordings'), size: { width: 720, height: 540 } } });
const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
const video = page.video();
try {
  await page.goto('http://127.0.0.1:4318/avatar/index.html');
  await page.getByText('Avatar rig preview · no motion loaded', { exact: true }).waitFor();
  await page.evaluate(clip => {
    window.__motionEnded = false;
    window.addEventListener('message', event => { if (event.source === window && event.data?.type === 'companion.avatar' && event.data.ended === 1) window.__motionEnded = true; });
    const caption = document.createElement('p'); caption.textContent = 'Requested text: ' + clip.text;
    Object.assign(caption.style, { position: 'absolute', top: '0', left: '0', right: '0', margin: '0', padding: '12px', font: '15px/1.4 system-ui', color: '#fff', background: '#171717' });
    document.body.append(caption);
    window.postMessage({ target: 'companion.avatar', action: 'load', clip, serial: 1 }, location.origin);
  }, clip);
  await page.getByText(clip.poseProfile === 'experimental-inverse' ? 'Pose correction test · ASL unverified' : 'Experimental rig · mapping unverified', { exact: true }).waitFor();
  await page.waitForTimeout(Math.min(2000, clip.frames.length / clip.fps * 500));
  await page.screenshot({ path: resolve(output, 'asl-smoke.png') });
  await page.waitForFunction(() => window.__motionEnded, null, { timeout: 60000 });
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('PASS: real checkpoint motion rendered to completion. ASL meaning and face retargeting remain unverified.');
} finally { await context.close(); await browser.close(); }
await copyFile(await video.path(), resolve(output, 'asl-smoke.webm'));
console.log('Saved playback evidence to ' + output);
