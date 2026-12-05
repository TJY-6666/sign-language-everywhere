import { writeFile, mkdir } from 'node:fs/promises';
import { validateMotion } from './bridge.mjs';
process.loadEnvFile('.env.local');
const base = 'http://127.0.0.1:4318', results = [];
const health = await (await fetch(`${base}/api/health`)).json();
if (!health.motionReady) throw new Error('Start the backend and wait for motionReady before benchmarking.');
await mkdir('output/motion', { recursive: true });
const prompts = ['Hello.', 'Please open the book.', 'A person explains the plan.', 'The water cycle describes how water moves between the ground, the ocean and the sky.'];
for (const [index, text] of prompts.entries()) {
  const started = performance.now();
  const response = await fetch(`${base}/api/motion`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.APP_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(180000) });
  const clip = await response.json();
  if (!response.ok) throw new Error(clip.error || `Model returned HTTP ${response.status}`);
  validateMotion(clip);
  await writeFile(`output/motion/phrase-${index + 1}.json`, JSON.stringify(clip));
  const result = { text, frames: clip.frames.length, motionSeconds: clip.frames.length / clip.fps, generationSeconds: clip.seconds,
    httpSeconds: Number(((performance.now() - started) / 1000).toFixed(3)), peakVramMiB: clip.peakVramMiB, reservedVramMiB: clip.reservedVramMiB,
    movingDimensions: clip.frames[0].filter((v, dimension) => clip.frames.some(frame => Math.abs(frame[dimension] - v) > 0.001)).length, accuracyReviewed: false };
  results.push(result); console.log(JSON.stringify(result));
}
await writeFile('output/motion/benchmark.json', JSON.stringify({ scope: 'Local model inference through the authenticated backend; no ASL quality or full-video validation.', results }, null, 2) + '\n');
