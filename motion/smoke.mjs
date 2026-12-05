import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createMotionGenerator } from './bridge.mjs';
import { validateText } from '../server/index.mjs';

const directory = resolve('output/motion');
await mkdir(directory, { recursive: true });
await writeFile(resolve(directory, 'worker.log'), '');
const text = validateText(process.argv.slice(2).join(' ') || 'Today we learn how plants use sunlight to grow.');
const env = { ...process.env, ENABLE_MOTION: '1', MOTION_PYTHON: resolve('.venv-motion/Scripts/python.exe'),
  MOTION_SOURCE_DIR: resolve('tmp/robostar-src'), MOTION_MODEL_DIR: resolve('models/robostar'),
  MOTION_BASE_DIR: resolve('models/mt5'), MOTION_DTYPE: 'bf16', MOTION_TRACE: '1' };
const started = performance.now();
const generator = createMotionGenerator({ env, onDiagnostic: text => { void appendFile(resolve(directory, 'worker.log'), text); } });
try {
  let lastReport = 0;
  while (!generator.ready) {
    if (!generator.error?.includes('warming up')) throw new Error(`${generator.error} See output/motion/worker.log.`);
    const elapsed = (performance.now() - started) / 1000;
    if (elapsed > 600) throw new Error('Model loading exceeded ten minutes. Inspect worker.log before retrying.');
    if (elapsed - lastReport >= 20) { console.log(`Model loading: ${Math.round(elapsed)}s`); lastReport = elapsed; }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const loadSeconds = Number(((performance.now() - started) / 1000).toFixed(2));
  console.log(`Model ready after ${loadSeconds}s. Running a real short-phrase inference.`);
  const clip = await generator.generate(text);
  const filename = resolve(directory, 'asl-smoke.json');
  await writeFile(filename, JSON.stringify(clip));
  const report = { text, model: clip.model, format: clip.format, fps: clip.fps, frames: clip.frames.length,
    motionSeconds: clip.frames.length / clip.fps, generationSeconds: clip.seconds,
    computeRatio: Number((clip.seconds / (clip.frames.length / clip.fps)).toFixed(3)),
    loadSeconds, peakVramMiB: clip.peakVramMiB, reservedVramMiB: clip.reservedVramMiB, accuracyReviewed: false, output: filename };
  await writeFile(resolve(directory, 'smoke-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally { generator.close(); }
