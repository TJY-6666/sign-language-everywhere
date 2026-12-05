"""Align evidenced mouth, chin or raised-index positions on locked MFD clips."""
import argparse
from collections import Counter
import importlib
from itertools import groupby
from pathlib import Path
import shutil
import subprocess

import numpy as np

from bim_image_fit import runs


pilot = importlib.import_module('pilot-mfd-tiers')
tracker = importlib.import_module('bim-retrack-repair')
read, write, sha = pilot.read, pilot.write, pilot.sha
FINGERTIPS = [8, 12, 16, 20]


def measure(rows, side, region, *, allow_donor_remap=True):
    column = 0 if side == 'left' else 1
    digits = [4, *FINGERTIPS] if region == 'chin' else FINGERTIPS
    widths = [row['width'] for row in rows if row['width'] > 0]
    if not widths:
        return []
    width = np.median(widths)
    observations = {}
    for i, row in enumerate(rows):
        hand = row['hands'][column]
        if hand is None or hand['cost'] > .72 or not row.get('face') or row['width'] < .65 * width:
            continue
        xy = np.asarray(hand['xy'])
        face = np.asarray(row['face'])
        eye = face[:2].mean(axis=0)
        mouth = face[2:4].mean(axis=0)
        chin = face[4]
        scale = np.array([np.linalg.norm(face[1] - face[0]), chin[1] - mouth[1] if region == 'chin' else mouth[1] - eye[1]])
        if min(scale) < 12:
            continue
        body = np.asarray(row['body'])[:, :2]
        elbow = ((body[column + 2] - body[:2].mean(axis=0)) * [.45 / width, -.45 / width]).tolist()
        if region == 'mouth':
            distance = np.linalg.norm(xy[FINGERTIPS, None] - face[None, 2:4], axis=2).min(axis=1)
            if distance.min() > .36 * scale[0]:
                continue
            observations[i] = dict(tip=FINGERTIPS[int(distance.argmin())], offset=(xy - mouth) / scale, elbow=elbow)
            continue
        if region == 'chin':
            if hand['cost'] > .49:
                continue
            other = row['hands'][1-column]
            if other is not None and np.min(np.linalg.norm(xy[:, None] - np.asarray(other['xy'])[None], axis=2)) < .10*width:
                continue
            allowed = [j for j in digits if xy[j, 1] >= chin[1]-.42*scale[1]]
            if not allowed:
                continue
            tip = min(allowed, key=lambda j: np.linalg.norm(xy[j] - chin))
            if np.linalg.norm(xy[tip] - chin) <= .44*scale[0]:
                observations[i] = dict(tip=tip, offset=(xy-chin)/scale, elbow=elbow)
            continue
        # Trust the visibly raised digit's position even when the tracker swaps its finger ID.
        order = sorted(FINGERTIPS, key=lambda index: xy[index, 1])
        top, runner_up = order[:2]
        if not allow_donor_remap and (top != 8 or not hand.get('label_agrees')):
            continue
        offset = (xy[top] - eye) / scale
        segment = xy[top] - xy[top - 3]
        span = np.linalg.norm(xy[9] - xy[0])
        if (not .68 < abs(offset[0]) < 2.28 or not -1.1 < offset[1] < .30
            or xy[runner_up, 1] - xy[top, 1] < .38 * scale[1]
            or -segment[1] < max(.43 * span, .65 * np.linalg.norm(segment))):
            continue
        direction = np.array([segment[0], -segment[1], 0.])
        direction /= np.linalg.norm(direction)
        inset = (xy[top-3, 0] - xy[[5, 9, 13, 17], 0].mean()) / span
        observations[i] = dict(tip=top, offset=offset, direction=direction, elbow=elbow, inset=inset)

    if region == 'head-index':
        observed = sorted(observations)
        for start, end in zip(observed, observed[1:]):
            if not 1 < end-start <= 3:
                continue
            a, b = observations[start], observations[end]
            if a['tip'] != b['tip'] or np.linalg.norm(a['offset'] - b['offset']) >= .74:
                continue
            for i in range(start+1, end):
                mix = (i-start)/(end-start)
                interpolated = {key: (1-mix)*np.asarray(a[key]) + mix*np.asarray(b[key])
                                for key in ('offset', 'direction', 'elbow', 'inset')}
                observations[i] = dict(tip=a['tip'], **interpolated)

    spans = runs(sorted(observations))
    if region == 'chin':
        stable = []
        for start, end in spans:
            nearby_tip = {i: Counter(observations[j]['tip'] for j in range(max(start,i-1),min(end,i+1)+1)).most_common(1)[0][0]
                          for i in range(start,end+1)}
            for _, indices in groupby(range(start,end+1), key=nearby_tip.get):
                stretch = list(indices)
                stable.append((stretch[0],stretch[-1]))
        spans = stable
    result = []
    for start, end in spans:
        if end - start < 3:
            continue
        tip, count = Counter(observations[i]['tip'] for i in range(start, end + 1)).most_common(1)[0]
        if region == 'chin' and count < .65*(end-start+1):
            continue
        for i in range(start, end + 1):
            row = observations[i]
            neighbours = [observations[j] for j in range(max(start, i-1), min(end, i+1)+1)]
            offsets = [item['offset'] if region == 'head-index' else item['offset'][tip] for item in neighbours]
            offset = np.median(offsets, axis=0) * [1, -1]
            weight = min(1., (i-start+1)/3, (end-i+1)/3)
            target = dict(index=i, side=side, region=region, point=8 if region=='head-index' else tip,
                          offset=offset.tolist(), weight=weight, elbow=[*row['elbow'], .80])
            if region == 'head-index':
                target.update(direction=np.median([item['direction'] for item in neighbours], axis=0).tolist(),
                              donor=row['tip'], inset=float(np.median([item['inset'] for item in neighbours])))
            result.append(target)
    return result


def rerun(before, output, requested):
    lock = read(before / 'sample-lock.json')
    review = read(before / 'ai-review.json')
    wanted = {slug: (side, region) for slug, side, region in requested}
    samples = [row for row in lock['selected_without_viewing'] if row['id'] in wanted]
    if before == output or len(samples) != len(requested) or any(review[row['id']]['decision'] != 'hold' for row in samples):
        raise ValueError('Use distinct held IDs and a separate output folder.')
    output.mkdir(parents=True, exist_ok=True)
    (output / '.work').mkdir(exist_ok=True)
    write(output / 'sample-lock.json', {**lock, 'selected_without_viewing': samples})
    batch = pilot.Pilot(output, rolling=True, expected_count=len(samples))
    manifest = {row['id']: row for row in read(before / 'candidates/SHA256.json')['recordings']}
    for sample in samples:
        slug = sample['id']
        old = before / 'candidates' / (slug + '.json')
        if sha(old) != review[slug]['motion_sha256']:
            raise ValueError('Previous candidate changed: ' + slug)
        source = batch.work / 'source' / slug
        shutil.copytree(before / '.work/source' / slug, source, dirs_exist_ok=True)
        rows = tracker.observations(source, batch.work / (slug + '-source.json'))
        targets = measure(rows, *wanted[slug])
        if not targets:
            raise ValueError('No sustained source landmark evidence: ' + slug)
        plan = batch.work / (slug + '-targets.json')
        write(plan, targets)
        subprocess.run(['node', Path(__file__).with_name('bim-fit-face-targets.mjs'), old, plan,
                        batch.clip(slug), batch.work / (slug + '-fit.json')], check=True)
    with pilot.batch_review.preview_server():
        batch.render(list(wanted))
    captures, files = [], {}
    for slug in wanted:
        capture = batch.capture(slug)
        assert capture['sha256'] == sha(batch.clip(slug))
        assert capture['source_sha256'] == manifest[slug]['source_frame_sequence_sha256'] == review[slug]['source_sha256']
        movie = batch.movie(slug)
        for path in (movie, batch.clip(slug)):
            files[path.relative_to(output).as_posix()] = sha(path)
        captures.append(capture)
    write(batch.work / 'capture.json', captures)
    write(batch.dest / 'SHA256.json', {'recordings': [manifest[slug] for slug in wanted], 'files': files})
    write(output / 'usage.json', {'sample_count': len(samples), 'additional_model_calls': 0, 'additional_batch_credits': 0})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('targets', nargs='+', help='ID:left|right:mouth|chin|head-index')
    args = parser.parse_args()
    requested = [target.split(':') for target in args.targets]
    if any(len(row) != 3 or row[1] not in ('left', 'right') or row[2] not in ('mouth', 'chin', 'head-index') for row in requested):
        parser.error('Each target must identify a held clip, a side, and a supported region.')
    rerun(args.before.resolve(), args.output.resolve(), requested)
