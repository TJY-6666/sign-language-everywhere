"""Verify results from an assigned Kaggle shard and record them in the local library."""

import argparse
from collections import Counter
import importlib
import json
from pathlib import Path
import re
from zipfile import ZipFile


batch = importlib.import_module('build-library')
storage = batch.storage


def require(condition, message):
    if not condition:
        raise ValueError(message)


def catalog_digest(rows):
    return storage.digest(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))


def verified_proof(archive, row, result, rules):
    key = row['id']
    state = result['state']
    filename = f'{key}.json'
    passing = state == 'local pass'
    details = {field: result[field] for field in (
        'motion', 'audit', 'clip_sha256', 'audit_sha256', 'source_sha256',
        'source_frame_count', 'rules_sha256', 'gates',
    )}
    for field in ('clip_sha256', 'audit_sha256', 'source_sha256'):
        require(re.fullmatch(r'[0-9a-f]{64}', details[field]), f'{key}: invalid {field}')
    require(details['rules_sha256'] == rules
            and isinstance(details['gates'], list) and bool(details['gates']) != passing,
            f'{key}: unexpected rules or gate verdict')
    digest = details['clip_sha256']
    proof_bytes = archive.read(f'audit/{filename}')
    motion = archive.read(f'clips/{digest}.json' if passing else f'held/{filename}')
    require(storage.digest(proof_bytes) == details['audit_sha256'] and storage.digest(motion) == digest,
            f'{key}: audit or motion differs from its receipt')
    proof = json.loads(proof_bytes)
    sample, review = proof['source'], proof['review']
    verdict = 'locally eligible' if passing else 'hold'
    require(proof['rules_sha256'] == rules and review['tracked_from_original'] is True
            and review['verdict'] == verdict and review['gates'] == details['gates']
            and review['motion_sha256'] == digest and review['source_sha256'] == details['source_sha256'],
            f'{key}: source review is inconsistent')
    source_pages = {batch.official_page(row[field]) for field in ('url', 'alternate_url') if row.get(field)}
    if row['malay']:
        initial, label = row['malay'][0].lower(), row['english'] or row['malay']
        source_pages.add(batch.official_page(f'https://bimsignbank.org/alphabets/{initial}/{label}'))
    require(sample['id'] == key and batch.matches(sample, row)
            and batch.official_page(sample['url']) in source_pages
            and sample['fps'] == 20 and sample['count'] == details['source_frame_count']
            and 2 <= sample['count'] <= 301,
            f'{key}: source recording differs from the assigned catalog row')
    clip = json.loads(motion)
    require(clip['format'] == 'landmarks-v1' and clip['source'] == sample['url']
            and clip['fps'] == sample['fps'] and len(clip['frames']) == sample['count'],
            f'{key}: motion differs from the reviewed recording')

    motion_dir = 'repairs' if 'face_repair' in review else 'candidates'
    audit_path = batch.WORK / 'audit' / filename
    motion_path = batch.WORK / motion_dir / filename
    require(details['motion'] == motion_path.relative_to(batch.ROOT).as_posix()
            and details['audit'] == audit_path.relative_to(batch.ROOT).as_posix(),
            f'{key}: unexpected evidence path')
    files = {audit_path: proof_bytes, motion_path: motion}
    if passing:
        entry_path = batch.LIBRARY / 'entries' / filename
        entry_bytes = archive.read(f'entries/{filename}')
        expected = dict(id=key, malay=row['malay'], english=row['english'], source=sample['url'],
                        source_id=row['source_id'], source_video=row['video_url'],
                        clip=f'../clips/{digest}.json', status='local_source_pass', review=details)
        require(result['entry'] == entry_path.relative_to(batch.ROOT).as_posix()
                and json.loads(entry_bytes) == expected, f'{key}: unexpected playable entry')
        files[batch.LIBRARY / 'clips' / f'{digest}.json'] = motion
        files[entry_path] = entry_bytes
    return files


def read_shard(path, rows, shard_hash, rules, passes_only):
    with ZipFile(path) as archive:
        names = archive.namelist()
        require(len(names) == len(set(names)) and archive.testzip() is None, 'Invalid Kaggle archive')
        progress = json.loads(archive.read('progress.json'))
        ready = json.loads(archive.read('catalog-ready.json'))
        require(progress['completed'] is True and progress['running'] is False
                and progress['paid_model_calls'] == 0 and progress['status']['pending'] == 0
                and progress['catalog_entries'] == len(rows), 'Shard did not finish with zero paid calls')
        require(ready['catalog_sha256'] == shard_hash, 'Results belong to a different shard')
        expected = {f'receipts/{row["id"]}.json' for row in rows}
        require(expected == {name for name in names if name.startswith('receipts/')},
                'Result IDs differ from the assigned shard')
        reports, entries, counts = [], {}, Counter()
        for row in rows:
            key = row['id']
            result = json.loads(archive.read(f'receipts/{key}.json'))
            state = result['state']
            counts[state] += 1
            require(all(result.get(field) == value for field, value in row.items()),
                    f'{key}: receipt differs from the assigned catalog row')
            if state == 'local pass':
                entries[key] = {field: result[field] for field in ('entry', 'clip_sha256')}
            elif state in batch.RETRYABLE:
                require(result.get('error') and result['error'] != batch.OLD_DISK_ERROR,
                        f'{key}: missing terminal error details')
                result.pop('log', None)
            else:
                require(state == 'hold', f'{key}: unexpected receipt state')
            if passes_only and state != 'local pass':
                continue
            files = verified_proof(archive, row, result, rules) if state not in batch.RETRYABLE else {}
            reports.append((row, {**result, 'execution': 'kaggle'}, files))
        require(ready['entries'] == entries and progress['available'] == len(entries)
                and progress['status'] == {**counts, 'pending': 0}, 'Shard summary differs from its receipts')
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--assignment', type=Path, required=True)
    parser.add_argument('--passes-only', action='store_true', help='Read older archives without hold evidence.')
    parser.add_argument('--check', action='store_true', help='Validate without writing local receipts.')
    args = parser.parse_args()

    catalog = storage.read(batch.LIBRARY / 'catalog.json')
    assignment = storage.read(args.assignment)
    full_hash = catalog_digest(catalog['entries'])
    ids = set(assignment['ids'])
    rows = [row for row in catalog['entries'] if row['id'] in ids]
    shard_hash = catalog_digest(rows)
    require(catalog['entries_sha256'] == assignment['catalog_sha256'] == full_hash
            and shard_hash == assignment['shard_sha256'] and 0 < len(rows) == len(ids) == len(assignment['ids']),
            'Assignment does not match the frozen catalog')
    rules = batch.audit.rule_digest()
    reports = read_shard(args.archive, rows, shard_hash, rules, args.passes_only)

    pending = []
    for row, result, files in reports:
        key = row['id']
        existing = batch.existing_receipt(row, rules)
        if existing:
            print('Kept existing receipt', key, existing['state'])
            continue
        for path, data in files.items():
            require(not path.exists() or path.read_bytes() == data, f'{key}: existing artifact differs at {path.name}')
        pending.append((key, result, files))
    for key, result, files in pending:
        if not args.check:
            for path, data in files.items():
                if not path.exists():
                    storage.atomic_write(path, data)
            batch.save(batch.WORK / 'receipts' / f'{key}.json', result)
        print('Verified' if args.check else 'Imported', key, result['english'], result['state'])


if __name__ == '__main__':
    main()
