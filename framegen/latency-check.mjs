import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
const headers = { Authorization: `Bearer ${process.env.APP_TOKEN}`, 'Content-Type': 'application/json' };
assert.ok(process.env.APP_TOKEN, 'Use --env-file=.env.local');
const base = 'http://127.0.0.1:4318';
const phrases = [
  'Today we will learn how plants use sunlight to grow.',
  'Please open the book.',
  'Retrieval augmented generation helps a language model answer questions by finding relevant documents before it writes a response.',
  'Can you retrieve the information from the knowledge base and use it to explain why the answer is supported by these sources?',
  'Sometimes the source is out of date, so the system should tell the user when it cannot find enough information to answer.',
  'You can pause the video and replay the last clip.',
];
const results = [];
for (const text of phrases) {
  const started = performance.now();
  const response = await fetch(base + '/api/framegen', { method: 'POST', headers, body: JSON.stringify({ text }), signal: AbortSignal.timeout(180000) });
  const video = await response.json();
  results.push({ text, status: response.status, httpSeconds: (performance.now() - started) / 1000, ...video });
  console.log(JSON.stringify({ status: response.status, httpSeconds: results.at(-1).httpSeconds, captureSeconds: video.sourceCaptureSeconds, renderSeconds: video.renderSeconds, motionSeconds: video.motionSeconds, duration: video.duration, error: video.error }));
  await mkdir('output/framegen-live', { recursive: true });
  await writeFile('output/framegen-live/latency-report.json', JSON.stringify({ scope: 'Six actual text-to-video requests; bypasses audio. Not a full YouTube session or an ASL quality test.', results }, null, 2) + '\n');
  assert.equal(response.status, 200, 'Local generation failed; see diagnostics and latency-report.json');
}
