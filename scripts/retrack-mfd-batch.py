"""Rerun an existing MFD sample lock with local tracking, fitting and replay."""

import argparse
import hashlib
import importlib
from pathlib import Path
import re
import shutil
import subprocess

pilot = importlib.import_module('pilot-mfd-tiers')
repair = importlib.import_module('bim-retrack-repair')
read, write, sha = pilot.read, pilot.write, pilot.sha
scripts = Path(__file__).resolve().parent


def rerun(before, output):
    if before == output:
        raise ValueError('Pick a separate output folder for the rerun.')
    lock = read(before / 'sample-lock.json')
    output.mkdir(parents=True, exist_ok=True)
    output_lock = output / 'sample-lock.json'
    if output_lock.exists() and read(output_lock) != lock:
        raise ValueError('Output belongs to a different sample lock.')
    write(output_lock, lock)
    samples = lock['selected_without_viewing']
    batch = pilot.Pilot(output, rolling=True, expected_count=len(samples))
    baseline = read(before / 'candidates/SHA256.json')
    sources = {row['id']: row for row in baseline['recordings']}
    captures = []
    for item in samples:
        slug = item['id']
        if not re.fullmatch(r'[a-z0-9-]+', slug):
            raise ValueError('Invalid sample ID: ' + slug)
        source = batch.work / 'source' / slug
        if not source.exists():
            shutil.copytree(before / '.work/source' / slug, source)
        stamp = read(before / '.work/avatar' / slug / 'capture.json')
        candidate = before / 'candidates' / (slug + '.json')
        if (stamp['sha256'] != sha(candidate) or
                stamp['source_sha256'] != sources[slug]['source_frame_sequence_sha256']):
            raise ValueError('Stale baseline replay: ' + slug)
        frame_hashes = (bytes.fromhex(sha(source / f'frame{i:03}.jpg')) for i in range(item['count']))
        if hashlib.sha256(b''.join(frame_hashes)).hexdigest() != stamp['source_sha256']:
            raise ValueError('Source frames changed: ' + slug)
        cache = batch.work / f'{slug}-{stamp["source_sha256"][:12]}-observations.json'
        clip = read(candidate)
        rows = repair.observations(source, cache)
        if len(rows) != item['count']:
            raise ValueError('Unexpected source frame count: ' + slug)
        gaps, targets = repair.prepare(clip, read(before / 'automatic' / (slug + '.json')), rows)
        shape, proposal, report = (batch.work / f'{slug}-{name}.json' for name in
                                   ('shape', 'proposals', 'local-results'))
        write(shape, clip)
        write(proposal, {'gaps': gaps, 'frames': targets})
        subprocess.run(['node', scripts / 'bim-fit-source-tracks.mjs', shape, proposal,
                        batch.clip(slug), report], check=True)
    with pilot.batch_review.preview_server():
        batch.render([item['id'] for item in samples])
    files = {}
    for item in samples:
        slug = item['id']
        clip = batch.clip(slug)
        capture = batch.capture(slug)
        if (capture['sha256'] != sha(clip) or
                capture['source_sha256'] != sources[slug]['source_frame_sequence_sha256']):
            raise ValueError('Replay does not match its source or motion: ' + slug)
        movie = batch.movie(slug)
        for path in (clip, movie):
            files[path.relative_to(output).as_posix()] = sha(path)
        captures.append(capture)
    write(batch.work / 'capture.json', captures)
    write(batch.dest / 'SHA256.json', {'recordings': baseline['recordings'], 'files': files})
    write(output / 'usage.json', {'sample_count': len(samples), 'additional_model_calls': 0,
                                  'additional_batch_credits': 0})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    rerun(args.before.resolve(), args.output.resolve())
