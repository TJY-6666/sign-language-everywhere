"""Recheck previously held MFD clips using local mouth and hand-release evidence."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from collections import Counter, defaultdict
import hashlib
import importlib
import json
from pathlib import Path
import subprocess
import tempfile

import cv2
import mediapipe as mp
import numpy as np

from mfd_release import apply_required_mouth, mouth_aperture, mouth_segments, release_targets
from mfd_release_replay import replay


gate = importlib.import_module('admit-bim-motion')
read = gate.read
ROOT = Path(__file__).resolve().parent.parent
cv2.setNumThreads(1)


def write(path, value):
    gate.atomic_write(path, (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))+'\n').encode('utf8'))


def fit_release(clip_path, clip, targets):
    by_frame = Counter(target['index'] for target in targets)
    targets = [target for target in targets if by_frame[target['index']] == 1]
    if not targets:
        return []
    with tempfile.TemporaryDirectory(prefix='mfd-release-') as work:
        plan, result, report = (Path(work)/name for name in ('plan.json', 'result.json', 'report.json'))
        write(plan, targets)
        subprocess.run(['node', ROOT/'scripts/bim-fit-face-targets.mjs', clip_path, plan, result, report], check=True)
        fitted = read(result)
        scores = {row['index']: row for row in read(report)}
    groups = defaultdict(list)
    for target in targets:
        groups[(target['side'], *target['release'])].append(target['index'])
    edits = []
    for (side, first, last), active in groups.items():
        if not all(i in scores for i in active) or not all(i in active for i in range(first, last+1)):
            continue
        core = [scores[i] for i in range(first, last+1)]
        before = float(np.median([r['beforeHigh'] for r in core]))
        after = float(np.median([abs(r['afterHigh']) for r in core]))
        if before < .036 or after > .58*before or any(scores[i]['after'] > scores[i]['before']+.002 for i in active):
            continue
        for i in active:
            clip['frames'][i] = fitted['frames'][i]
        edits.append(dict(side=side, source_release=[first,last], frames=[min(active),max(active)],
                          before=round(before,5), after=round(after,5)))
    return edits


def measure_source(mesh, directory, rows, full_rate):
    samples, digest = [], hashlib.sha256()
    stride = 1 if full_rate else 2
    for i, observation in enumerate(rows):
        jpeg = (directory/f'frame{i:03}.jpg').read_bytes()
        digest.update(hashlib.sha256(jpeg).digest())
        if i % stride:
            continue
        image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f'Unreadable source {directory.name}/{i}')
        mouth = None
        if observation['width'] >= 30:
            faces = mesh.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB)).multi_face_landmarks
            if faces:
                h, w = image.shape[:2]
                landmarks = np.asarray([(p.x*w, p.y*h) for p in faces[0].landmark])
                mouth = mouth_aperture(landmarks, observation)
        samples.append(mouth)
    return samples, digest.hexdigest(), stride


def rerun(before, output, sources, library):
    lock = read(before/'sample-lock.json')['selected_without_viewing']
    previous = read(before/'ai-review.json')
    approved = {file.stem: gate.digest(file.read_bytes()) for file in (library/'entries').glob('*.json')}
    old_size = len(approved)
    selected = [item for item in lock if item['id'] not in approved and previous[item['id']]['decision']=='hold']
    output.mkdir(parents=True, exist_ok=True)
    lock_path = output/'sample-lock.json'
    if lock_path.exists() and read(lock_path)['selected_without_viewing'] != selected:
        raise ValueError('Pending sample lock changed. Use a separate output folder.')
    write(lock_path, dict(selected_without_viewing=selected))
    review_path = before/'mouth-reviews.json'
    mouth_reviews = read(review_path) if review_path.exists() else {}

    def scan_group(group):
        complete = []
        with mp.solutions.face_mesh.FaceMesh(static_image_mode=True, max_num_faces=1,
                                              min_detection_confidence=.70) as mesh:
            for item in group:
                slug = item['id']
                prior = previous[slug]
                clip_path = before/'candidates'/f'{slug}.json'
                raw = clip_path.read_bytes()
                clip = json.loads(raw)
                observations = read(before/'.work/observations'/f'{slug}.json')
                rows = observations['rows']
                assert len(clip['frames']) == len(rows) == item['count'] and clip['fps'] == item['fps'] == 20
                assert gate.digest(raw) == prior['motion_sha256']
                evidence = mouth_reviews.get(slug)
                samples, fingerprint, stride = measure_source(mesh, sources/'.work/source'/slug, rows, bool(evidence))
                assert observations['source_sha256'] == fingerprint == prior['source_sha256']
                targets = release_targets(rows)
                repairs = fit_release(clip_path, clip, targets)
                mouth_repairs = apply_required_mouth(clip['frames'], samples, evidence, fingerprint)
                record = dict(id=slug, name=item['english'], frames=len(rows), source_sha256=fingerprint,
                              before_sha256=prior['motion_sha256'], release_proposals=len(targets), release_repairs=repairs,
                              mouth_samples_visible=sum(value is not None for value in samples),
                              visible_mouth_openings=[[a*stride,b*stride] for a,b in mouth_segments(samples)],
                              mouth_repairs=mouth_repairs, prior_finding=prior['finding'])
                if repairs or mouth_repairs:
                    clip['reviewStatus'] = 'local_repair_candidate'
                    file = output/'candidates'/f'{slug}.json'
                    write(file, clip)
                    record['after_sha256'] = gate.digest(file.read_bytes())
                # A localized replay comparison can't clear the earlier whole-sign hold.
                record['decision'] = 'hold'
                complete.append(record)
                print(f"{slug}: {len(rows)} frames, {len(repairs)} releases, {len(mouth_repairs)} mouth tracks", flush=True)
        return complete

    with ThreadPoolExecutor(max_workers=3) as workers:
        by_id = {row['id']: row for group in workers.map(scan_group, (selected[i::3] for i in range(3))) for row in group}
    records = [by_id[item['id']] for item in selected]
    write(output/'local-review.json', records)
    now = {file.stem: gate.digest(file.read_bytes()) for file in (library/'entries').glob('*.json')}
    assert now == approved
    summary = dict(scanned=len(records), frames_scanned=sum(row['frames'] for row in records),
                   release_proposed=sum(bool(row['release_proposals']) for row in records),
                   corrected=[row['id'] for row in records if 'after_sha256' in row],
                   visible_mouth_openings=sum(bool(row['visible_mouth_openings']) for row in records),
                   mouth_added=sum(bool(row['mouth_repairs']) for row in records),
                   newly_admitted=[], library_size=old_size, paid_model_calls=0, paid_model_credits=0)
    write(output/'result.json', summary)
    print(summary, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--sources', type=Path, default=Path('output/mfd-100'))
    parser.add_argument('--library', type=Path, default=Path('models/bim-library/mfd'))
    parser.add_argument('--replay-only', action='store_true', help='Resume from a completed local scan')
    args = parser.parse_args()
    before, output, sources = args.before.resolve(), args.output.resolve(), args.sources.resolve()
    if not args.replay_only:
        rerun(before, output, sources, args.library.resolve())
    preview = importlib.import_module('review-mfd-batch').preview_server
    replay(before, output, sources, preview, read, write, gate.digest)
