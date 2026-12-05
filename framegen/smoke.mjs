import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const base = 'http://127.0.0.1:4318', token = process.env.APP_TOKEN;
assert.ok(token, 'Run with node --env-file=.env.local framegen/smoke.mjs');
const headers = { Authorization: `Bearer ${token}` };
const deadline = Date.now() + 180000;
let health;
do {
  health = await (await fetch(base + '/api/health')).json();
  if (health.framegenReady && health.transcriptionReady) break;
  if (Date.now() > deadline || /exited|could not load/i.test(health.motionStatus + health.framegenStatus)) throw new Error(health.motionStatus + ' / ' + health.framegenStatus);
  await new Promise(resolve => setTimeout(resolve, 1000));
} while (true);
assert.equal(health.generationEnabled, false, 'Paid generation must stay disabled.');
const started = performance.now();
const transcription = await fetch(base + '/api/transcribe', { method: 'POST', headers: { ...headers, 'Content-Type': 'audio/webm' }, body: await readFile('transcription/sample.webm') });
assert.equal(transcription.status, 200);
const transcript = await transcription.json(); assert.ok(transcript.text);
await mkdir('output/framegen-live', { recursive: true });
const results = [];
for (const [index, text] of [transcript.text, 'Please open the book.'].entries()) {
  const requestStarted = performance.now();
  const response = await fetch(base + '/api/framegen', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(180000) });
  const video = await response.json(); assert.equal(response.status, 200, JSON.stringify(video));
  assert.equal(video.accuracyReviewed, false); assert.equal(video.format, 'generated-video');
  const media = await fetch(base + video.url, { headers }); assert.equal(media.status, 200);
  const bytes = Buffer.from(await media.arrayBuffer()); assert.equal(bytes.subarray(0, 4).toString('hex'), '1a45dfa3');
  await writeFile(`output/framegen-live/clip-${index+1}.webm`, bytes);
  results.push({ text, ...video, httpSeconds: (performance.now() - requestStarted) / 1000, bytes: bytes.length });
  console.log(`PASS: real clip ${index+1}, ${video.frameCount} frames, ${video.duration.toFixed(2)}s playback, ${results.at(-1).httpSeconds.toFixed(2)}s HTTP chain.`);
}
const report = { scope: 'Synthetic speech to real CPU Whisper, real RoboSTAR, rig capture, real SD-Turbo and WebM. Second phrase verifies persistent workers. Not actual YouTube audio or ASL comprehension.', transcript, totalSeconds: (performance.now() - started) / 1000, results };
await writeFile('output/framegen-live/report.json', JSON.stringify(report, null, 2) + '\n');
console.log('Saved output/framegen-live/report.json. No paid API calls.');
