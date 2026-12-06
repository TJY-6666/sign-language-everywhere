import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalBimLibrary } from '../server/bim-local-library.mjs';
import { createTranscriber } from '../transcription/bridge.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const directory = join(project, 'output/bim-competition-mfd-preview');
const library = await openLocalBimLibrary(directory);
const allowedFiles = new Set((await readdir(directory, { recursive: true, withFileTypes: true }))
  .filter(file => file.isFile()).map(file => join(file.parentPath, file.name)));
const port = Number(process.argv[2] ?? 4340);
const cache = resolve(project, '../output/asr-cache');
const english = join(cache, 'models--Systran--faster-whisper-tiny.en/snapshots');
const [englishSnapshot] = await readdir(english).catch(() => []);
const snapshots = join(cache, 'models--SeamlessX--malaysian-faster-whisper-small-v3-ct2/snapshots');
const [malaySnapshot] = await readdir(snapshots).catch(() => []);
const transcriber = createTranscriber({ env: { ...process.env,
  ASR_PYTHON: resolve(project, '../.venv-asr/Scripts/python.exe'), HF_HUB_OFFLINE: '1',
  ...(englishSnapshot ? { ASR_MODEL: join(english, englishSnapshot) } : {}),
  ...(malaySnapshot ? { ASR_MALAY_MODEL: join(snapshots, malaySnapshot) } : {}),
} });
const model = await fetch('http://127.0.0.1:4332/health').then(() => null).catch(() =>
  spawn(process.execPath, [join(project, 'scripts/start-bim-model.mjs')], { stdio: 'inherit', windowsHide: true }));

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.zip': 'application/zip', '.glb': 'model/gltf-binary' };
function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function collect(request, limit) {
  const bytes = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw RangeError('Request is too large');
    bytes.push(chunk);
  }
  return Buffer.concat(bytes);
}

async function serve(request, response) {
  const authority = `127.0.0.1:${request.socket.localPort}`;
  if (request.headers.host !== authority) return json(response, 403, { error: 'Open the local address.' });
  const url = new URL(request.url, `http://${authority}`);
  const { pathname } = url;
  const origin = request.headers.origin;
  if (origin && origin !== url.origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    return json(response, 403, { error: 'Use the local BIM page or extension.' });
  }
  try {
    if (request.method === 'POST' && pathname === '/api/bim/sentence') {
      if (!request.headers['content-type']?.startsWith('application/json')) return json(response, 415, { error: 'Send JSON.' });
      let input;
      try { input = JSON.parse(await collect(request, 4096)); } catch { return json(response, 400, { error: 'Send a short sentence as JSON.' }); }
      if (typeof input?.text !== 'string' || !input.text.trim() || input.text.length > 300) {
        return json(response, 400, { error: 'Enter a sentence of up to 300 characters.' });
      }
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      return json(response, 200, await library.sequence(input.text, { ...input, signal: controller.signal }));
    }
    if (request.method === 'GET' && pathname === '/api/bim/speech') return json(response, 200, { ready: transcriber.ready });
    if (request.method === 'POST' && pathname === '/api/bim/speech' && origin === url.origin) {
      if (!transcriber.ready) return json(response, 503, { error: 'The local speech model is warming up.' });
      const audio = await collect(request, 5 * 1024 * 1024);
      const result = await transcriber.transcribe(audio, request.headers['content-type'], url.searchParams.get('language') === 'ms' ? 'ms' : 'en');
      return json(response, 200, result);
    }
    if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { error: 'Method unavailable.' });
    const aliases = { '/': 'index.html', '/bim-lookup.html': 'index.html', '/classroom.html': 'bim-classroom.html' };
    const file = join(directory, aliases[pathname] ?? decodeURIComponent(pathname));
    if (!allowedFiles.has(file)) return json(response, 404, { error: 'File unavailable.' });
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': (await stat(file)).size, 'Cache-Control': pathname.startsWith('/clips/') ? 'private, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff' });
    if (request.method === 'HEAD') response.end();
    else createReadStream(file).on('error', () => response.destroy()).pipe(response);
  } catch {
    if (!response.destroyed && !response.headersSent) json(response, 503, { error: 'Couldn’t prepare BIM locally. Try again.' });
  }
}

const servers = (port === 4340 ? [4340, 4328] : [port]).map(listener => createServer(serve)
  .listen(listener, '127.0.0.1', () => console.log(`Local BIM demo at http://127.0.0.1:${listener}/`)));
function stop() {
  for (const server of servers) server.close();
  transcriber.close();
  model?.kill();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
