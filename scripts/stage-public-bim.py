"""Build a fresh Cloudflare asset directory from exact approved BIM clip versions."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
LIBRARY = ROOT / 'models/bim-library'
MYSIGN = 'https://huggingface.co/datasets/mysigner/MySign'
LICENSE = 'https://creativecommons.org/licenses/by-nc-sa/4.0/'
CREDIT = 'Jiayu Shen, Kalin Stefanov, Lay-Ki Soon, Vee Yee Chong, Alpha Agape Gopalai, and KokSheik Wong (MySign, 2026)'
PUBLIC_FRAME_FIELDS = {
    'pose', 'left', 'right', 'leftTrackingWeight', 'rightTrackingWeight', 'imageFit',
    'contact', 'cheekContact', 'approach', 'head', 'eyesClosed', 'browFurrow',
    'mouthOpen', 'mouthFrown', 'lipPurse', 'tongueOut', 'cheekPuff',
}


def read(path):
    return json.loads(path.read_bytes())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def under_root(relative, parent):
    path = (ROOT / relative).resolve(strict=True)
    path.relative_to(parent.resolve())
    return path


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n').encode()


def staged_motion(row, revision, source_hashes, ready):
    if row['dataset'] == 'mysign':
        source = under_root(row['fbx'], ROOT)
        with source.open('rb') as file:
            if hashlib.file_digest(file, 'sha256').hexdigest() != source_hashes[row['recording']]:
                raise ValueError(f'{row["id"]}: FBX differs from the pinned MySign recording')
        motion = under_root(row['clip'], ROOT)
        attribution = dict(credit=CREDIT, source=MYSIGN + '/blob/' + revision + '/' + row['recording'],
                           license='CC BY-NC-SA 4.0', license_url=LICENSE,
                           changes='Converted from FBX to 20 fps avatar landmarks; fingertips estimated from the rig.')
    elif row['dataset'] == 'mfd':
        if not row.get('public_permission_evidence') or not row.get('attribution'):
            raise ValueError(f'{row["id"]}: require explicit public redistribution permission for this derivative')
        match = ready['entries'].get(row['id'])
        if not match or match['clip_sha256'] != row['sha256']:
            raise ValueError(f'{row["id"]}: approval does not match the admitted motion')
        entry = under_root(match['entry'], LIBRARY / 'mfd/entries')
        motion = (entry.parent / read(entry)['clip']).resolve(strict=True)
        motion.relative_to(LIBRARY / 'mfd/clips')
        attribution = {field: row['attribution'][field] for field in ('credit', 'source', 'license', 'license_url', 'changes')}
    else:
        raise ValueError(f'{row["id"]}: unknown motion source')
    raw = motion.read_bytes()
    if digest(raw) != row['sha256']:
        raise ValueError(f'{row["id"]}: clip no longer matches the public approval')
    clip = json.loads(raw)
    if clip['format'] != 'landmarks-v1' or clip['fps'] != 20 or not 2 <= len(clip['frames']) <= 301:
        raise ValueError(f'{row["id"]}: unsupported avatar motion')
    exported = {key: clip[key] for key in ('format', 'fps', 'armScale') if key in clip}
    exported['frames'] = [{key: value for key, value in frame.items() if key in PUBLIC_FRAME_FIELDS}
                          for frame in clip['frames']]
    exported['attribution'] = attribution
    return encoded(exported), attribution


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--approval', type=Path, default=ROOT / 'deploy/bim-motion/public-approval.json')
    parser.add_argument('--output', type=Path, default=ROOT / 'output/bim-public-assets')
    args = parser.parse_args()
    target = args.output.resolve()
    if not target.is_relative_to(ROOT / 'output') or target.exists():
        parser.error('Use a fresh release directory inside output/.')
    approval = read(args.approval)
    revision = approval['mysign_revision']
    if not re.fullmatch(r'[a-f0-9]{40}', revision):
        parser.error('Invalid MySign source revision.')
    manifest = LIBRARY / 'sources/mysign' / f'file-manifest-{revision}.csv'
    with manifest.open(encoding='utf-8-sig', newline='') as f:
        source_hashes = {row['rfilename']: row['sha256'].lower() for row in csv.DictReader(f)}
    ready = read(LIBRARY / 'mfd/catalog-ready.json')
    files, entries, aliases = {}, [], set()
    for row in approval['entries']:
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,79}', row['id']) or any(item['id'] == row['id'] for item in entries):
            raise ValueError('Invalid or duplicate public ID')
        for alias in row['aliases']:
            if not alias or alias in aliases or alias != alias.strip().lower():
                raise ValueError('Invalid or duplicate public alias')
            aliases.add(alias)
        asset, attribution = staged_motion(row, revision, source_hashes, ready)
        if len(asset) > 2 * 1024 * 1024:
            raise ValueError('Public clip exceeds extension limits')
        sha = digest(asset)
        files[sha] = asset
        entries.append(dict(id=row['id'], label=row['label'], aliases=row['aliases'], sha256=sha, attribution=attribution))
    if not entries:
        parser.error('The public allowlist is empty.')

    clips = target / 'clips'
    clips.mkdir(parents=True)
    for sha, data in files.items():
        path = clips / (sha + '.json')
        path.write_bytes(data)
        preview = subprocess.check_output(['node', ROOT / 'scripts/check-bim-physics.mjs', '--dense', path],
                                          encoding='utf-8', cwd=ROOT)
        if not json.loads(preview)['passed']:
            raise ValueError(f'{sha}: public motion failed the avatar physics checks')
    (target / '_headers').write_text(
        '/*\n  X-Content-Type-Options: nosniff\n  Cross-Origin-Resource-Policy: cross-origin\n'
        '/index.json\n  Cache-Control: public, max-age=0, must-revalidate\n  Access-Control-Allow-Origin: *\n'
        '/clips/*\n  Cache-Control: public, max-age=31536000, immutable\n  Access-Control-Allow-Origin: *\n',
        encoding='utf-8',
    )
    (target / 'index.json').write_bytes(encoded(dict(version=1, language='BIM', entries=entries)))
    print(f'Staged {len(entries)} approved clips in {target}')


if __name__ == '__main__':
    main()
