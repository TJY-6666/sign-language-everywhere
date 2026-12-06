import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bimSenses, bimTermKey } from '../public/bim-terms.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = process.argv[2];
const mfdPreview = origin === '--mfd-preview';
if (!mfdPreview && !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin ?? '')) throw Error('Provide the public workers.dev origin or --mfd-preview.');
const out = path.join(root, 'output', mfdPreview ? 'bim-competition-mfd-preview' : 'bim-competition-site');
const folders = ['clips', 'extension', 'downloads'];
await Promise.all(folders.map(folder => mkdir(path.join(out, folder), { recursive: true })));

const vocabulary = [
  ['Book', 'buku', 'A book with pages for reading.'], ['Chair', 'kerusi', 'A seat for one person.'],
  ['Pen', null, 'An instrument for writing in ink.'], ['Table', 'meja', 'Furniture with a flat top.'],
  ['Bag', 'beg', 'A flexible container for carrying things.'], ['Box', 'kotak', 'A rigid container for holding things.'],
  ['Pencil', 'pensil', 'An instrument for writing or drawing in graphite.'],
];
const competitionNouns = new Set(['Bag', 'Box', 'Pencil']);
const extra = new Map(vocabulary.map(([label, alias, meaning]) => [label, {
  aliases: [label.toLowerCase(), alias].filter(Boolean), meaning,
}]));
const catalog = [...bimSenses];
const entries = [];
for (const folder of ['bim', 'bim-sentence']) {
  const dir = path.join(root, 'assets', folder);
  const index = JSON.parse(await readFile(path.join(dir, 'index.json'), 'utf8'));
  for (const entry of index.entries) {
    const { sha256, id, label, attribution } = entry;
    if (mfdPreview && competitionNouns.has(label)) continue;
    const metadata = extra.get(label);
    const aliases = entry.aliases ?? metadata?.aliases;
    if (!aliases?.length || !attribution?.license || !attribution?.source) throw Error(`Missing publication metadata for ${id}.`);
    const filename = `${sha256}.json`;
    const bytes = await readFile(path.join(dir, 'clips', filename));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error(`Wrong motion version for ${id}.`);
    await writeFile(path.join(out, 'clips', filename), bytes);
    entries.push({ ...entry, aliases });
    if (metadata) aliases.forEach((term, i) => {
      const language = i ? 'ms' : 'en';
      catalog.push({ senseId: `${language}-${term}`, term, language, meaning: metadata.meaning, motionId: id });
    });
  }
}

const spatialObjects = [];
if (mfdPreview) {
  const library = path.resolve(root, '../models/bim-library/mfd');
  const ready = JSON.parse(await readFile(path.join(library, 'catalog-ready.json'), 'utf8'));
  const admitted = new Set(['local_source_pass', 'ai_visual_pass', 'user_approved']);
  const indexedFiles = new Set(Object.values(ready.entries).map(({ entry }) => path.basename(entry)));
  for (const file of await readdir(path.join(library, 'entries'))) {
    if (!file.endsWith('.json') || indexedFiles.has(file)) continue;
    const row = JSON.parse(await readFile(path.join(library, 'entries', file), 'utf8'));
    const sha256 = /^\.\.\/clips\/([a-f0-9]{64})\.json$/.exec(row.clip ?? '')?.[1];
    if (!ready.entries[row.id] && admitted.has(row.status) && sha256) {
      ready.entries[row.id] = { entry: `models/bim-library/mfd/entries/${file}`, clip_sha256: sha256 };
    }
  }
  const spatialIds = new Set(['mfd-1010', 'mfd-1074', 'mfd-1102']); // Bag, Box, Pencil.
  const aliasesUsed = new Set(entries.flatMap(entry => entry.aliases.map(bimTermKey)));
  const skipped = [];
  for (const [id, { entry, clip_sha256: sha256 }] of Object.entries(ready.entries)) {
    try {
      const entryPath = path.resolve(root, '..', entry);
      if (path.dirname(entryPath) !== path.join(library, 'entries') || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(id) || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw Error('Invalid motion index entry.');
      }
      const row = JSON.parse(await readFile(entryPath, 'utf8'));
      const clipPath = path.join(library, 'clips', `${sha256}.json`);
      if (path.resolve(path.dirname(entryPath), row.clip) !== clipPath) throw Error('Unexpected motion file.');
      const bytes = await readFile(clipPath);
      if (bytes.length > 2 * 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('Wrong motion version or size.');
      validateLandmarks(JSON.parse(bytes));
      const label = row.english?.trim() || row.malay?.trim();
      if (!label || label.length > 120) throw Error('Invalid motion label.');
      const terms = [...new Map([['en', row.english], ['ms', row.malay]].flatMap(([language, name]) =>
        (name ?? '').split(/,(?![^()]*\))/u).map(bimTermKey).filter(Boolean).map(term => [term, language]))).entries()];
      const aliases = terms.map(([term]) => term).filter(term => term.length <= 160 && !aliasesUsed.has(term));
      if (!aliases.length) aliases.push(id);
      const attribution = { credit: 'Source reference: BIM Sign Bank, Malaysian Federation of the Deaf',
        source: row.source, changes: 'Converted from the source recording to avatar motion for local testing.' };
      await writeFile(path.join(out, 'clips', `${sha256}.json`), bytes);
      entries.push({ id, label, aliases, sha256, attribution });
      for (const alias of aliases) aliasesUsed.add(alias);
      for (const [offset, [term, language]] of terms.entries()) catalog.push({ senseId: `${language}-${id}-${offset}`, term, language,
        meaning: `${label} · ${row.malay} (MFD source)`, motionId: id });
      if (spatialIds.has(id)) spatialObjects.push({ motionId: id, gloss: label.toUpperCase(), terms: terms.map(([term]) => term) });
    } catch (error) {
      skipped.push(`${id}: ${error.message}`);
    }
  }
  if (skipped.length) console.warn(`${skipped.length} motions could not be staged\n${skipped.join('\n')}`);
}

const pub = path.join(root, 'public');
const avatar = path.join(root, 'extension', 'avatar');
const html = (await readFile(path.join(pub, 'bim-lookup.html'), 'utf8'))
  .replace('<html lang="en">', '<html lang="en" data-hosted-demo>')
  .replace('<script type="module" src="/bim-lookup.js">', '<script src="/extension/bim-origin.js"></script>\n  <script type="module" src="/bim-lookup.js">')
  .replace(/^.*<nav aria-label="BIM tools".*\r?\n/m, line => mfdPreview ? line.replace('/classroom.html', '/bim-classroom.html') :
    line.replace('<a href="/classroom.html">Classroom captions</a>', '<a href="#extension-help">YouTube and Meet</a>'))
  .replace('<fieldset id="candidates"', mfdPreview ? `<details id="browse-library">
          <summary>Browse the local library</summary>
          <label for="library-filter">Find a term</label>
          <input id="library-filter" type="search" placeholder="Search in English or Malay">
          <p id="library-results" role="status"></p>
          <div id="library-terms" class="sentence"></div>
        </details>
        <fieldset id="candidates"` : '<fieldset id="candidates"')
  .replace('</main>', mfdPreview ? '</main>' : `  <details id="extension-help">
      <summary>Use BIM signing in YouTube or Google Meet</summary>
      <ol>
        <li>Download and extract the Chrome extension using the link above.</li>
        <li>Open Chrome’s Extensions page, enable Developer mode, then choose Load unpacked and select the extracted folder.</li>
        <li>Turn on captions in YouTube or Meet. In YouTube, open BIM Sign Lookup from the Chrome toolbar. In Meet, select Open BIM signing on the page.</li>
      </ol>
      <p>When the panel is open, it sends caption text to the demo server. Use it with captions you have permission to share.</p>
    </details>
  </main>`)
  .replace('Watch a sentence in BIM or look up a single sign.', mfdPreview
    ? 'Local library preview. Try “The bag is above the box.” or look up a word in English or Malay.'
    : 'Try a simple English or Malay sentence with “above” or “below,” or look up a single sign. Motions are pending BIM user review.');

await Promise.all([
  writeFile(path.join(out, 'index.html'), html),
  writeFile(path.join(out, 'index.json'), JSON.stringify({ version: 1, language: 'BIM', entries, spatialObjects })),
  writeFile(path.join(out, 'lookup-data.json'), JSON.stringify({ catalog, released: [], decisions: [] })),
  writeFile(path.join(out, 'extension', 'bim-origin.js'), 'globalThis.CompanionBimOrigin = location.origin;\n'),
  cp(path.join(root, 'assets', 'bim', '_headers'), path.join(out, '_headers')),
  cp(path.join(root, 'extension', 'bim-library.js'), path.join(out, 'extension', 'bim-library.js')),
  ...(mfdPreview ? ['bim-classroom.html', 'bim-classroom.js'].map(file => cp(path.join(pub, file), path.join(out, file))) : []),
  ...['bim-lookup.js', 'bim-lookup.css', 'bim-player.js', 'bim-terms.js', 'bim-sentence.js']
    .map(file => cp(path.join(pub, file), path.join(out, file))),
  cp(avatar, path.join(out, 'avatar'), { recursive: true, filter: source => {
    const parts = path.relative(avatar, source).split(path.sep);
    return !parts.some(part => ['phrases', 'demo', 'index.html'].includes(part)) && !source.endsWith('.test.mjs');
  } }),
]);
const windows = process.platform === 'win32';
const extensionMode = mfdPreview ? ['--local-demo'] : ['--bim-origin', origin, '--hosted-sentences'];
execFileSync(windows ? 'py' : 'python3', [...(windows ? ['-3'] : []), path.join(root, 'scripts', 'package-extension.py'),
  ...extensionMode, '--output', path.join(out, 'downloads', 'bim-sign-lookup.zip')], { stdio: 'inherit' });
console.log(`${entries.length} demo motions staged in ${out}`);
