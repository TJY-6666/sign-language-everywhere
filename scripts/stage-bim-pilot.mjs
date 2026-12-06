import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBimReview } from '../server/bim-review.mjs';
import { senseVersion } from '../public/bim-terms.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = /^[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const escapeText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function validateEntry(entry) {
  const { id, state, approvedAt, sense, senseId, attribution, sha256, motionUrl } = entry;
  if (state !== 'approved' || !id || !Number.isFinite(Date.parse(approvedAt)) || !sense || sense.senseId !== senseId
    || senseVersion(sense) !== entry.senseVersion || !sha.test(sha256) || motionUrl !== `/api/bim/published/${sha256}.json`
    || !attribution?.credit || !attribution.license || URL.parse(attribution.source ?? '')?.protocol !== 'https:'
    || URL.parse(attribution.license_url ?? '')?.protocol !== 'https:') throw Error('Invalid approved BIM release entry.');
}

export async function stageBimPilot(bimReview, outputDirectory) {
  const snapshot = await bimReview.published();
  if (snapshot.version !== 1 || snapshot.language !== 'BIM' || !snapshot.entries.length) {
    throw Error('The BIM pilot needs at least one approved motion.');
  }
  snapshot.entries.forEach(validateEntry);
  const manifest = { version: 1, language: 'BIM', entries: snapshot.entries.map(entry => {
    const { id, state, approvedAt, senseId, label, sha256, motionUrl } = entry;
    const { term, language, meaning, example, motionId } = entry.sense;
    const { source, credit, license, license_url, changes } = entry.attribution;
    const sense = { senseId, term, language, meaning, example, motionId };
    return { id, state, approvedAt, senseId, senseVersion: senseVersion(sense), label, sha256, motionUrl, sense,
      attribution: { source, credit, license, license_url, changes } };
  }) };
  const clips = await Promise.all([...new Set(manifest.entries.map(entry => entry.sha256))].map(async hash => {
    const bytes = await bimReview.publishedMotion(hash);
    if (digest(bytes) !== hash) throw Error('An approved motion does not match its SHA-256.');
    return { hash, bytes };
  }));
  if (JSON.stringify(await bimReview.published()) !== JSON.stringify(snapshot)) throw Error('The BIM release changed during staging. Try again.');

  const defaultSentence = manifest.entries[0].sense.example || manifest.entries[0].sense.term;
  const publicDir = path.join(root, 'public');
  const template = await readFile(path.join(publicDir, 'bim-lookup.html'), 'utf8');
  const html = template.replace('<html lang="en">', '<html lang="en" data-published-pilot>')
    .replace(/^.*<nav aria-label="BIM tools".*\r?\n/m, '')
    .replace('>The book is above the table.</textarea>', () => '>' + escapeText(defaultSentence) + '</textarea>');
  const catalog = manifest.entries.map(entry => entry.sense);
  const released = manifest.entries.map(({ sense, motionUrl, ...entry }) => entry);
  await mkdir(outputDirectory, { recursive: true });
  const target = await mkdtemp(path.join(outputDirectory, 'bim-reviewed-pilot-'));
  const clipDir = path.join(target, 'api', 'bim', 'published');
  await mkdir(clipDir, { recursive: true });
  const avatar = path.join(root, 'extension', 'avatar');
  await Promise.all([
    writeFile(path.join(target, 'index.html'), html),
    writeFile(path.join(target, 'lookup-data.json'), JSON.stringify({ catalog, released, decisions: [] })),
    writeFile(path.join(target, 'release-index.json'), JSON.stringify(manifest, null, 2)),
    writeFile(path.join(target, '_headers'), '/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n/lookup-data.json\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n/release-index.json\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n/api/bim/published/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: public, max-age=31536000, immutable\n'),
    ...clips.map(({ hash, bytes }) => writeFile(path.join(clipDir, `${hash}.json`), bytes)),
    ...['bim-lookup.js', 'bim-lookup.css', 'bim-player.js', 'bim-terms.js'].map(name => cp(path.join(publicDir, name), path.join(target, name))),
    cp(avatar, path.join(target, 'avatar'), { recursive: true, filter: source => {
      const parts = path.relative(avatar, source).split(path.sep);
      return !parts.some(part => ['phrases', 'demo'].includes(part)) && !source.endsWith('.test.mjs') && path.basename(source) !== 'index.html';
    } }),
  ]);
  return target;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const output = path.join(root, 'output');
  try {
    const directory = await stageBimPilot(createBimReview({ directory: path.join(output, 'bim-review') }), output);
    console.log(`Staged approved BIM pilot: ${directory}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
