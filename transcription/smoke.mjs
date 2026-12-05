import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createTranscriber } from './bridge.mjs';

const asr = createTranscriber();
const started = Date.now();
try {
  while (!asr.ready && Date.now() - started < 180_000) {
    if (asr.error !== 'Speech model is warming up') throw new Error(asr.error);
    await setTimeout(250);
  }
  if (!asr.ready) throw new Error('Speech model did not become ready within three minutes');
  const file = process.argv[2] || 'transcription/sample.wav';
  const mime = file.endsWith('.webm') ? 'audio/webm' : 'audio/wav';
  console.log(JSON.stringify(await asr.transcribe(await readFile(resolve(file)), mime), null, 2));
} finally {
  asr.close();
}
