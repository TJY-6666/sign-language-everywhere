"""Screen a frozen MFD cohort without a hosted model or library writes."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from bim_paired_motion import (open_palm_turns, repair_paired_turn, scan_turn_rows,
                               short_continuity_faults, solve_interactions)


storage = importlib.import_module('admit-bim-motion')
SCRIPTS = Path(__file__).resolve().parent


def repeated(indices):
    return any(b - a <= 3 for a, b in zip(indices, indices[2:]))


def wrist_route_issue(hand):
    if hand['wristP90'] <= .135:
        return False
    # A small, stable projection offset can come from different limb proportions.
    # Keep checking the motion independently and keep large or unobserved offsets on hold.
    return (hand['wristP90'] > .185 or hand['visible'] < max(14, hand['active'] * .74)
            or hand['wristPathP90'] is None or hand['wristPathP90'] > .095
            or hand['observedStrokePairs'] < 4 or hand['wristStrokeP90'] > .12)


def original_fingerprints(sample, source_root):
    key = sample['id']
    frames = source_root / key
    source_info = storage.read(frames / 'source.json')
    raw_digest = hashlib.sha256()
    track_digest = hashlib.sha256()
    files = [frames / f'frame{i:03}.jpg' for i in range(sample['count'])]
    verified_frames = []
    for path in files:
        frame = path.read_bytes()
        raw_digest.update(frame)
        fingerprint = hashlib.sha256(frame).digest()
        verified_frames.append(fingerprint)
        track_digest.update(fingerprint)
    if (raw_digest.hexdigest() != source_info['frame_sequence_sha256']
            or any(sample[field] != source_info[field] for field in ('id', 'url', 'fps', 'count'))):
        raise ValueError(f'Frozen source differs from its recorded manifest for {key}')
    return files, verified_frames, track_digest.hexdigest()


def trajectory_candidates(current, source, directory):
    fitted = directory / 'trajectory.json'
    report = directory / 'trajectory-report.json'
    subprocess.run(['node', SCRIPTS / 'bim-fit-observed-motion.mjs', current, source,
                    fitted, report, 'trajectory', directory], check=True)
    fit = storage.read(report)
    if fit['trial'] and fit['physics']['passed']:
        yield fitted, 'trajectory'
    for draft in sorted(directory.glob('trajectory-draft-*.json')):
        smoothed = directory / f'{draft.stem}-smoothed.json'
        proof = directory / 'trajectory-physics.json'
        subprocess.run(['node', SCRIPTS / 'bim-bake-soft-transitions.mjs', draft, smoothed, proof],
                       check=True)
        if storage.read(proof)['after']['passed']:
            yield smoothed, 'trajectory-continuity'


def audit(sample, source_root, candidates, observation_folders, library, face_repairs=None):
    key = sample['id']
    if not re.fullmatch(r'[a-z0-9-]+', key):
        raise ValueError(f'Invalid sample ID {key}')
    motion = candidates / f'{key}.json'
    status = 'pending'
    if library is not None:
        entry = library / 'entries' / motion.name
        if entry.is_file():
            motion = (entry.parent / storage.read(entry)['clip']).resolve()
            if motion.parent != (library / 'clips').resolve():
                raise ValueError(f'Invalid library clip path for {key}')
            status = 'admitted'
    row = dict(id=key, library_status=status)
    evidence = [path for directory in observation_folders for path in (
        directory / f'{key}.json', directory / key / 'source-tracks.json',
    ) if path.is_file()]
    if not motion.is_file():
        return dict(row, verdict='missing local inputs')

    files, verified_frames, digest = original_fingerprints(sample, source_root)
    observations = next((data for path in evidence if (data := storage.read(path))['source_sha256'] == digest), None)
    if observations is None and evidence:
        return dict(row, verdict='source differs from cache')
    tracked_from_original = observations is None
    if tracked_from_original:
        import cv2
        import numpy as np

        def images():
            for path, fingerprint in zip(files, verified_frames):
                data = path.read_bytes()
                if hashlib.sha256(data).digest() != fingerprint:
                    raise ValueError(f'{key}: frame changed during tracking')
                image = cv2.imdecode(np.frombuffer(data,np.uint8),cv2.IMREAD_COLOR)
                if image is None:
                    raise ValueError(f'{key}: unreadable original frame {path.name}')
                yield image

        observations = dict(source_sha256=digest, rows=scan_turn_rows(images()))
    data = motion.read_bytes()
    motion_hash = storage.digest(data)
    if status == 'admitted' and motion.stem != motion_hash:
        raise ValueError(f'Library clip does not match its hash for {key}')
    def run(script, *args):
        return json.loads(subprocess.check_output(['node', SCRIPTS / script, *args], encoding='utf-8'))

    def inspect(path, source_path):
        payload = path.read_bytes()
        motion_clip = json.loads(payload)
        if len(motion_clip['frames']) != sample['count'] or motion_clip['fps'] != sample['fps']:
            raise ValueError(f'Source and clip frame counts or rates differ for {key}')
        metrics = run('check-bim-source-replay.mjs', path, source_path)
        motion_hash = storage.digest(payload)
        if metrics['source_sha256'] != digest or metrics['motion_sha256'] != motion_hash:
            raise ValueError(f'Source or motion changed during playback review for {key}')
        physics = run('check-bim-physics.mjs', '--dense', path)
        return replay_gates(motion_clip, observations['rows'], metrics, physics)

    # Evaluate one immutable motion across all local checks, including during live library updates.
    with TemporaryDirectory(prefix='mfd-local-audit-') as directory:
        exact_motion = Path(directory) / 'motion.json'
        exact_source = Path(directory) / 'source.json'
        exact_motion.write_bytes(data)
        exact_source.write_text(json.dumps(observations), encoding='utf-8')
        checked = inspect(exact_motion, exact_source)
        if tracked_from_original and 'incomplete hand evidence' in checked['gates']:
            rescan = importlib.import_module('mfd-batch.rescan-observations')
            recovered = rescan.recover_wrists(files, observations['rows'])
            if any(hashlib.sha256(path.read_bytes()).digest() != fingerprint
                   for path, fingerprint in zip(files, verified_frames)):
                raise ValueError(f'{key}: an original frame changed during wrist retracking')
            if any(recovered):
                row['wrist_retracking'] = dict(recovered=recovered, before_gates=checked['gates'])
                exact_source.write_text(json.dumps(observations), encoding='utf-8')
                checked = inspect(exact_motion, exact_source)
            if 'incomplete hand evidence' in checked['gates'] and all(item.get('body') for item in observations['rows']):
                try:
                    recovered = rescan.recover_expanded(list(images()), observations['rows'])
                except ValueError as error:
                    if not str(error).startswith('No body landmarks in frame '):
                        raise
                    row['expanded_retracking'] = dict(unavailable=str(error))
                else:
                    row['expanded_retracking'] = dict(recovered=recovered, before_gates=checked['gates'])
                    exact_source.write_text(json.dumps(observations), encoding='utf-8')
                    checked = inspect(exact_motion, exact_source)
        original = checked
        current = exact_motion
        pair_stage = 'two-hand position or shape'
        repair_steps = []
        faults = checked['physics_findings']
        collisions = [issue for issue in faults if issue['issue'] != 'continuity']
        if (face_repairs is not None and collisions
                and all(issue['issue'] in {'torso', 'oppositeHand', 'oppositeForearm'} for issue in collisions)
                and sum(issue['samples'] for issue in collisions) <= 8
                and sum(issue['samples'] for issue in faults) <= 48):
            proposed = Path(directory) / 'clearance.json'
            proof = Path(directory) / 'clearance-proof.json'
            subprocess.run(['node', SCRIPTS / 'bim-fit-clearance.mjs', current, exact_source, proposed, proof,
                            'collision-only'],
                           stdout=subprocess.DEVNULL, check=True)
            if max(storage.read(proof)['maxMarkerDrift']) <= .065:
                rechecked = inspect(proposed, exact_source)
                remaining = rechecked['physics_findings']
                if (set(rechecked['gates']) <= set(checked['gates'])
                        and all(issue['issue'] == 'continuity' for issue in remaining)
                        and sum(issue['samples'] for issue in remaining) < sum(issue['samples'] for issue in faults)):
                    current, checked, faults = proposed, rechecked, remaining
                    repair_steps.append(dict(mode='local-clearance', gates=checked['gates']))
        if (face_repairs is not None and 'incomplete hand evidence' not in checked['gates']
                and any(issue['issue'] in {'torso', 'wrist', 'elbow'} for issue in faults)):
            proposed = Path(directory) / 'arm-geometry.json'
            proof = Path(directory) / 'arm-geometry-proof.json'
            fit_mode = 'face' if checked['source']['visibleFaceFrames'] else 'physical'
            subprocess.run(['node', SCRIPTS / 'bim-fit-physics.mjs', current, exact_source,
                            proposed, proof, fit_mode], check=True)
            rechecked = inspect(proposed, exact_source)
            remaining = rechecked['physics_findings']
            wrist = [issue for issue in remaining if issue['issue'] == 'wrist']
            wrist_repair = False
            if (wrist and all(issue['issue'] in {'wrist', 'continuity'} for issue in remaining)
                    and all(issue['samples'] <= 24 and issue['worst'] <= 8 for issue in wrist)):
                bounded = Path(directory) / 'wrist-range.json'
                subprocess.run(['node', SCRIPTS / 'bim-fit-wrist-range.mjs', proposed, bounded, proof],
                               check=True)
                proposed = bounded
                rechecked = inspect(proposed, exact_source)
                remaining = rechecked['physics_findings']
                wrist_repair = True
            if (set(rechecked['gates']) <= set(checked['gates'])
                    and all(issue['issue'] == 'continuity' for issue in remaining)
                    and sum(issue['samples'] for issue in remaining) <= 48):
                current, checked, faults = proposed, rechecked, remaining
                repair_steps.append(dict(mode='arm-geometry', gates=checked['gates']))
                if wrist_repair:
                    repair_steps.append(dict(mode='wrist-range', gates=checked['gates']))
        if face_repairs is not None:
            for attempt in range(2):
                if not short_continuity_faults(faults):
                    break
                proposed = Path(directory) / f'smoothed-motion-{attempt}.json'
                proof = Path(directory) / 'transition-physics.json'
                subprocess.run(['node', SCRIPTS / 'bim-bake-soft-transitions.mjs',
                                current, proposed, proof], check=True)
                if not storage.read(proof)['changed']:
                    break
                rechecked = inspect(proposed, exact_source)
                remaining = rechecked['physics_findings']
                if (not set(rechecked['gates']) <= set(checked['gates'])
                        or any(issue['issue'] != 'continuity' for issue in remaining)
                        or sum(issue['samples'] for issue in remaining) >= sum(issue['samples'] for issue in faults)):
                    break
                current, checked, faults = proposed, rechecked, remaining
                repair_steps.append(dict(mode='continuity', gates=checked['gates']))
        if (face_repairs is not None and 'physics' in checked['gates']
                and 'incomplete hand evidence' not in checked['gates']
                and any(issue['issue'] in {'torso', 'oppositeForearm', 'continuity'} for issue in faults)):
            proposed = Path(directory) / 'coherent-depth.json'
            subprocess.run(['node', SCRIPTS / 'bim-fit-coherent-depth.mjs', current, exact_source, proposed], check=True)
            after = storage.read(proposed.with_suffix('.json.proof'))['after']
            settled = False
            if short_continuity_faults(after['checks']):
                smoothed = Path(directory) / 'coherent-depth-smoothed.json'
                proof = Path(directory) / 'coherent-depth-transition.json'
                subprocess.run(['node', SCRIPTS / 'bim-bake-soft-transitions.mjs', proposed, smoothed, proof], check=True)
                proposed, after, settled = smoothed, storage.read(proof)['after'], True
            if after['passed']:
                rechecked = inspect(proposed, exact_source)
                allowed = set(checked['gates']) | {'faceMiss'}
                if set(rechecked['gates']) <= allowed:
                    current, checked = proposed, rechecked
                    repair_steps.append(dict(mode='coherent-depth', gates=checked['gates']))
                    if settled:
                        repair_steps.append(dict(mode='continuity', gates=checked['gates']))
        if face_repairs is not None and pair_stage in checked['gates'] and 'incomplete hand evidence' not in checked['gates']:
            if 'paired-palm-turn' in checked['interaction_findings'] and 'physics' not in checked['gates']:
                repaired, phases = repair_paired_turn(storage.read(current), observations['rows'])
                if any(phase['accepted'] for phase in phases):
                    proposed = Path(directory) / 'synchronized-palms.json'
                    proposed.write_text(json.dumps(repaired, allow_nan=False), encoding='utf-8')
                    rechecked = inspect(proposed, exact_source)
                    if (set(rechecked['gates']) <= set(checked['gates'])
                            and interaction_frames(rechecked) < interaction_frames(checked)):
                        current, checked = proposed, rechecked
                        repair_steps.append(dict(mode='open-palm-turn', gates=checked['gates']))
            for attempt in range(2):
                if pair_stage not in checked['gates']:
                    break
                rebuilt = solve_interactions(storage.read(current), observations['rows'])
                accepted = [phase['mode'] for phase in rebuilt['report'] if phase['accepted']]
                if not accepted:
                    break
                proposed = Path(directory) / f'paired-{attempt}.json'
                proposed.write_text(json.dumps(rebuilt['clip'], allow_nan=False), encoding='utf-8')
                rechecked = inspect(proposed, exact_source)
                new_gates = set(rechecked['gates']) - set(original['gates'])
                if 'physics' in rechecked['gates'] or new_gates - {'nearMiss'}:
                    break
                if ('physics' not in checked['gates']
                        and interaction_frames(rechecked) >= interaction_frames(checked)):
                    break
                current, checked = proposed, rechecked
                repair_steps.append(dict(mode='paired', phases=accepted, gates=checked['gates']))
                if pair_stage not in checked['gates']:
                    break

        def repair_replay(mode, target):
            nonlocal current, checked
            if face_repairs is None or target not in checked['gates'] or 'physics' in checked['gates']:
                return
            stage = Path(directory) / f'{mode}-replay-{len(repair_steps)}'
            stage.mkdir()
            modes = ('face-pair', 'face-guide', 'face') if mode == 'face' else (mode,)
            for attempt in range(2 if mode == 'face' else 1):
                guide = stage / 'measurements.json'
                proof = stage / 'proposal-proof.json'
                guide.write_text(json.dumps(checked['measurements']), encoding='utf-8')
                improved = False
                for method in modes:
                    proposed = stage / f'{method}-{attempt}.json'
                    subprocess.run(['node', SCRIPTS / 'bim-fit-face-replay.mjs',
                                    current, guide, proposed, proof, method], check=True)
                    if not proposed.is_file():
                        continue
                    fix_jump = storage.read(proof).get('needsContinuity')
                    if fix_jump:
                        smoothed = stage / f'smoothed-{method}-{attempt}.json'
                        subprocess.run(['node', SCRIPTS / 'bim-bake-soft-transitions.mjs',
                                        proposed, smoothed, proof], check=True)
                        if not storage.read(proof)['after']['passed']:
                            continue
                        proposed = smoothed
                    rechecked = inspect(proposed, exact_source)
                    clears = target not in rechecked['gates']
                    old_misses, new_misses = [set(result['source']['faceMiss']) for result in (checked, rechecked)]
                    improves_face = mode == 'face' and len(new_misses) <= len(old_misses) - 2 and len(new_misses-old_misses) <= 1
                    if set(rechecked['gates']) <= set(checked['gates']) and (clears or improves_face):
                        current, checked, improved = proposed, rechecked, True
                        repair_steps.append(dict(mode=method, gates=checked['gates']))
                        if fix_jump:
                            repair_steps.append(dict(mode=f'{mode}-continuity', gates=checked['gates']))
                        break
                if not improved or target not in checked['gates']:
                    break

        if ('faceMiss' in checked['gates']
                and ('wrist route' not in checked['gates'] or 'incomplete hand evidence' in checked['gates'])):
            repair_replay('face', 'faceMiss')
        elif checked['measurements']['eyeCupFrames'] and 'wrist route' in checked['gates']:
            repair_replay('eye-wrist', 'wrist route')
        elif 'nearMiss' in checked['gates']:
            repair_replay('near-hand', 'nearMiss')
        if (face_repairs is not None and 'hand shape' in checked['gates']
                and not {'physics', 'incomplete hand evidence'}.intersection(checked['gates'])):
            proposed = Path(directory) / 'fingers.json'
            proof = Path(directory) / 'finger-proof.json'
            subprocess.run(['node', SCRIPTS / 'bim-fit-visible-digits.mjs', current, exact_source, proposed, proof], check=True)
            if storage.read(proof).get('amount'):
                rechecked = inspect(proposed, exact_source)
                if 'hand shape' not in rechecked['gates'] and set(rechecked['gates']) < set(checked['gates']):
                    current, checked = proposed, rechecked
                    repair_steps.append(dict(mode='visible-digits', gates=checked['gates']))
            if 'hand shape' in checked['gates']:
                proposed = Path(directory) / 'observed-shape.json'
                proof = Path(directory) / 'observed-shape-proof.json'
                subprocess.run(['node', SCRIPTS / 'bim-fit-observed-motion.mjs', current, exact_source,
                                proposed, proof, 'shape-only'], check=True)
                if storage.read(proof)['trial']:
                    rechecked = inspect(proposed, exact_source)
                    if 'hand shape' not in rechecked['gates'] and set(rechecked['gates']) < set(checked['gates']):
                        current, checked = proposed, rechecked
                        repair_steps.append(dict(mode='observed-shape', gates=checked['gates']))
            if 'hand shape' in checked['gates']:
                shapes = Path(directory) / 'fingertip-candidates'
                shapes.mkdir()
                subprocess.run(['node', SCRIPTS / 'bim-fit-fingertips.mjs',
                                current, exact_source, shapes], check=True)
                for proposed in sorted(shapes.glob('fit-*.json'), reverse=True):
                    rechecked = inspect(proposed, exact_source)
                    turns = rechecked['interaction_findings'].get('paired-palm-turn', [])
                    refit_turn = (not checked['interaction_findings'] and turns
                                  and all(issue['issue'] == 'paired_straight_fingers_curl_on_gather' for issue in turns)
                                  and set(rechecked['gates']) - {pair_stage} < set(checked['gates']))
                    if refit_turn:
                        repaired, phases = repair_paired_turn(storage.read(proposed), observations['rows'])
                        if any(phase['accepted'] for phase in phases):
                            proposed = proposed.with_name(proposed.stem + '-paired.json')
                            proposed.write_text(json.dumps(repaired, allow_nan=False), encoding='utf-8')
                            rechecked = inspect(proposed, exact_source)
                    if 'hand shape' not in rechecked['gates'] and set(rechecked['gates']) < set(checked['gates']):
                        current, checked = proposed, rechecked
                        repair_steps.append(dict(mode='fingertip-projection', gates=checked['gates']))
                        if refit_turn:
                            repair_steps.append(dict(mode='open-palm-turn', gates=checked['gates']))
                        break
        wrist_needs_repair = 'wrist route' in checked['gates']
        enough_evidence = 'incomplete hand evidence' not in checked['gates']
        depth_first = wrist_needs_repair and 'faceMiss' in checked['gates'] and enough_evidence
        if depth_first:
            repair_replay('wrist-depth', 'wrist route')
        if (face_repairs is not None
                and {'hand shape', 'wrist route'}.intersection(checked['gates'])
                and not {'physics', 'incomplete hand evidence'}.intersection(checked['gates'])):
            for proposed, mode in trajectory_candidates(current, exact_source, Path(directory)):
                rechecked = inspect(proposed, exact_source)
                if set(rechecked['gates']) < set(checked['gates']):
                    current, checked = proposed, rechecked
                    repair_steps.append(dict(mode=mode, gates=checked['gates']))
                    if not {'hand shape', 'wrist route'}.intersection(checked['gates']):
                        break
        if not depth_first and 'wrist route' in checked['gates'] and enough_evidence:
            repair_replay('wrist-depth', 'wrist route')
        if (face_repairs is not None and 'wrist route' in checked['gates'] and enough_evidence
                and 'physics' not in checked['gates']):
            proposed = Path(directory) / 'coherent-wrist.json'
            subprocess.run(['node', SCRIPTS / 'bim-fit-coherent-depth.mjs', current, exact_source, proposed,
                            'wrist-route'], check=True)
            physics = storage.read(proposed.with_suffix('.json.proof'))['after']
            steps = ['coherent-wrist']
            for attempt in range(3):
                if not short_continuity_faults(physics['checks']):
                    break
                smoothed = Path(directory) / f'coherent-wrist-{attempt}.json'
                proof = Path(directory) / f'coherent-wrist-{attempt}-proof.json'
                subprocess.run(['node', SCRIPTS / 'bim-bake-soft-transitions.mjs', proposed, smoothed, proof], check=True)
                outcome = storage.read(proof)
                if not outcome['changed']:
                    break
                proposed, physics = smoothed, outcome['after']
                steps.append('continuity')
            if physics['passed']:
                rechecked = inspect(proposed, exact_source)
                if 'wrist route' not in rechecked['gates'] and set(rechecked['gates']) < set(checked['gates']):
                    current, checked = proposed, rechecked
                    repair_steps.extend(dict(mode=stage, gates=checked['gates']) for stage in steps)
        if (face_repairs is not None and 'hand shape' in checked['gates'] and enough_evidence
                and 'physics' not in checked['gates']):
            proposed = Path(directory) / 'palm-shape.json'
            subprocess.run(['node', SCRIPTS / 'bim-fit-palm-shape.mjs', current, exact_source, proposed], check=True)
            palm = inspect(proposed, exact_source)
            collisions = palm['physics_findings']
            depth_clearance = (collisions and all(issue['issue'] in {'oppositeForearm', 'oppositeHand'} for issue in collisions)
                               and sum(issue['samples'] for issue in collisions) <= 48)
            if depth_clearance and set(palm['gates']) <= set(checked['gates']) | {'physics'}:
                separated = Path(directory) / 'palm-shape-depth.json'
                subprocess.run(['node', SCRIPTS / 'bim-fit-coherent-depth.mjs', proposed, exact_source,
                                separated], check=True)
                proposed, palm = separated, inspect(separated, exact_source)
            if 'hand shape' not in palm['gates'] and set(palm['gates']) < set(checked['gates']):
                current, checked = proposed, palm
                repair_steps.append(dict(mode='palm-shape', gates=checked['gates']))
                if depth_clearance:
                    repair_steps.append(dict(mode='coherent-depth', gates=checked['gates']))
        if wrist_needs_repair and 'wrist route' not in checked['gates']:
            repair_replay('face', 'faceMiss')
        if repair_steps and set(checked['gates']) < set(original['gates']):
            dst = face_repairs / f'{key}.json'
            storage.atomic_write(dst, current.read_bytes())
            row['face_repair'] = dict(mode=repair_steps[-1]['mode'], path=str(dst), before_sha256=motion_hash,
                                      before_gates=original['gates'], steps=repair_steps)
            motion_hash = checked['measurements']['motion_sha256']
        else:
            checked = original
    checked.pop('measurements', None)
    return dict(row, **checked, source_sha256=digest, motion_sha256=motion_hash, tracked_from_original=tracked_from_original)


def interaction_frames(result):
    return sum(len(issue['frames']) for findings in result['interaction_findings'].values() for issue in findings)


def audit_with_depth_retry(sample, source, candidates, observations, library, repairs, retry_depth):
    row = audit(sample, source, candidates, observations, library, repairs)
    if (not retry_depth or row['verdict'] != 'hold'
            or 'incomplete hand evidence' in row['gates']):
        return row

    import cv2
    import numpy as np

    converter = importlib.import_module('bim-video-to-landmarks')
    files, fingerprints, signature = original_fingerprints(sample, source)
    if signature != row['source_sha256']:
        raise ValueError('The original frames changed before the depth retry')
    images = []
    for file, fingerprint in zip(files, fingerprints):
        data = file.read_bytes()
        if hashlib.sha256(data).digest() != fingerprint:
            raise ValueError(f'Original frame changed during the depth retry: {file}')
        image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError(f'Unreadable original frame: {file}')
        images.append(image)
    try:
        tracked = converter.detect(images, metric_depth=True, recovered=[[], []])
    except ValueError as error:
        if not str(error).startswith(('No body landmarks in frame ', 'Missing metric body pose at frame ')):
            raise
        return dict(row, depth_retry=dict(unavailable=str(error)))
    clip, _ = converter.convert_observations(tracked, sample['english'], sample['url'],
                                             faces=converter.facial_observations(images))
    clip['reviewStatus'] = 'unreviewed_preview'
    name = sample['id'] + '.json'
    with TemporaryDirectory(prefix='mfd-depth-retry-') as draft:
        draft = Path(draft)
        seed = draft / name
        seed.write_text(json.dumps(clip, allow_nan=False), encoding='utf-8')
        alternative = audit(sample, source, draft, (), None, draft / 'repairs')
        test = dict(recipe='metric body depth', seed_sha256=storage.digest(seed.read_bytes()),
                    gates=alternative['gates'])
        if alternative['source_sha256'] != signature:
            raise ValueError('The original frames changed while checking the depth retry')
        if alternative['verdict'] != 'locally eligible':
            return dict(row, depth_retry=test)
        repair = alternative.get('face_repair', {})
        final = Path(repair['path']) if repair else seed
        after = final.read_bytes()
        if storage.digest(after) != alternative['motion_sha256']:
            raise ValueError('Depth retry result changed after local replay')
        output = repairs / name
        storage.atomic_write(output, after)
        input_hash = row.get('face_repair', {}).get('before_sha256', row['motion_sha256'])
        steps = [dict(mode='metric-depth-reconversion'), *repair.get('steps', [])]
        alternative['face_repair'] = dict(mode=steps[-1]['mode'], path=str(output), before_sha256=input_hash,
                                           before_gates=row['gates'], steps=steps)
        return dict(alternative, depth_retry=test)


def rule_digest():
    avatar = SCRIPTS.parent / 'extension/avatar'
    files = {Path(__file__).resolve(), SCRIPTS / 'mfd-batch/rescan-observations.py',
             SCRIPTS / 'join-bim-clips.mjs', avatar / 'vendor/three.module.js'}
    for root, patterns in ((SCRIPTS, ('check-bim-*.mjs', 'bim-*.mjs', 'bim-*.py', 'bim_*.py')),
                           (avatar, ('*.js', 'assets/*.glb'))):
        for pattern in patterns:
            files.update(root.glob(pattern))
    stamp = hashlib.sha256()
    for path in sorted(files):
        stamp.update(path.relative_to(SCRIPTS.parent).as_posix().encode())
        stamp.update(hashlib.sha256(path.read_bytes()).digest())
    return stamp.hexdigest()


def audit_checkpoint(sample, source, candidates, face_repairs, rules, directory, retry_depth=False):
    key = sample['id']
    name = f'{key}.json'
    checkpoint, motion = directory / name, candidates / name
    repair_folder = str(face_repairs.resolve()) if face_repairs is not None else None
    if checkpoint.is_file() and motion.is_file():
        saved = storage.read(checkpoint)
        row = saved['row']
        if (saved['rules_sha256'] == rules and saved['repair_folder'] == repair_folder
                and saved.get('retry_depth', False) == retry_depth
                and row['id'] == key and row['tracked_from_original']
                and saved['input_sha256'] == storage.digest(motion.read_bytes())
                and row['source_sha256'] == original_fingerprints(sample, source)[2]):
            final = face_repairs / name if 'face_repair' in row and face_repairs is not None else motion
            if final.is_file() and storage.digest(final.read_bytes()) == row['motion_sha256']:
                return row
    row = audit_with_depth_retry(sample, source, candidates, (), None, face_repairs, retry_depth)
    if row['verdict'] in ('hold', 'locally eligible'):
        if rule_digest() != rules:
            raise RuntimeError('Local audit rules changed during verification.')
        original = row.get('face_repair', {}).get('before_sha256', row['motion_sha256'])
        storage.atomic_write(checkpoint, json.dumps(dict(rules_sha256=rules, repair_folder=repair_folder, retry_depth=retry_depth,
                             input_sha256=original, row=row)).encode('utf-8'))
    return row


def replay_gates(clip, rows, metrics, physics):
    findings = []
    source = metrics['summary']
    active = [hand for hand in source['hands'].values() if hand['active'] >= 9]
    if not active or any(hand['visible'] < max(8, hand['active'] * .70) for hand in active):
        findings.append('incomplete hand evidence')
    if not physics['passed']:
        findings.append('physics')
    paired = solve_interactions(clip, rows, check=True)['report']
    metrics['eyeCupFrames'] = [row['frames'] for row in paired if row['mode']=='eye-cups' and not row['before']]
    interactions = {}
    for result in paired:
        if result['before']:
            interactions.setdefault(result['mode'], []).extend(result['before'])
    turns = open_palm_turns(rows)
    if turns:
        mismatches = json.loads(subprocess.check_output(
            ['node', SCRIPTS / 'check-bim-paired-turn.mjs'],
            input=json.dumps(dict(clip=clip, turns=turns), allow_nan=False), encoding='utf-8',
        ))
        if mismatches:
            interactions['paired-palm-turn'] = mismatches
    if interactions:
        findings.append('two-hand position or shape')
    if repeated(source['nearMiss']):
        findings.append('nearMiss')
    face = sorted(set(source['faceMiss']))
    persistent_face = any(b - a <= 8 for a, b in zip(face, face[6:]))
    if persistent_face or any(repeated(indices) for indices in source['faceMissByAnchor'].values()):
        findings.append('faceMiss')
    if any(wrist_route_issue(hand) for hand in active):
        findings.append('wrist route')
    if any((hand['shapeP90'] or 0) > .58 or any(repeated(indices) for indices in hand['digitMistakesByJoint'].values())
           for hand in active):
        findings.append('hand shape')

    return dict(verdict='hold' if findings else 'locally eligible', gates=findings, source=source,
                interaction_findings=interactions, physics_findings=physics['checks'], measurements=metrics)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('locked_batch', type=Path)
    parser.add_argument('candidates', type=Path)
    parser.add_argument('report', type=Path)
    parser.add_argument('--observations', nargs='+', type=Path, default=[],
                        help='Optional caches. A recording without a cache is tracked from its locked original.')
    parser.add_argument('--library', type=Path)
    parser.add_argument('--ids', nargs='+', help='Use only these IDs from the frozen cohort.')
    parser.add_argument('--workers', type=int, choices=range(1, 5), default=2)
    parser.add_argument('--face-repairs', type=Path, help='Save independently rechecked local motion repairs in a separate directory.')
    parser.add_argument('--retry-depth', action='store_true',
                        help='Reconvert held recordings from their originals using metric body depth.')
    parser.add_argument('--resume', action='store_true', help='Reuse verified per-recording local results.')
    args = parser.parse_args()
    if args.resume and (args.library or args.observations):
        parser.error('Resume requires independent tracking from the original recordings.')
    if args.retry_depth and (not args.face_repairs or args.observations):
        parser.error('A depth retry uses original frames and requires a separate repair output directory.')
    if args.face_repairs:
        dst=args.face_repairs.resolve()
        if args.library or dst == args.candidates.resolve() or dst.is_relative_to(SCRIPTS.parent / 'models/bim-library'):
            parser.error('Repair output must be separate from the input candidates and the library.')
        args.face_repairs.mkdir(parents=True, exist_ok=True)
    samples = storage.read(args.locked_batch / 'sample-lock.json')['selected_without_viewing']
    if len({sample['id'] for sample in samples}) != len(samples):
        raise ValueError('Duplicate samples in the lock')
    if any(not re.fullmatch(r'[a-z0-9-]+', sample['id']) for sample in samples):
        raise ValueError('Invalid sample ID in the lock')
    if args.ids:
        requested = set(args.ids)
        if requested - {sample['id'] for sample in samples}:
            parser.error('All requested IDs must be present in the sample lock.')
        samples = [sample for sample in samples if sample['id'] in requested]
    source = args.locked_batch / '.work/source'

    rules = rule_digest()
    checkpoint_directory = args.report.parent / 'checkpoints' / rules
    def check(sample):
        if args.resume:
            return audit_checkpoint(sample, source, args.candidates, args.face_repairs, rules,
                                    checkpoint_directory, args.retry_depth)
        return audit_with_depth_retry(sample, source, args.candidates, args.observations, args.library,
                                      args.face_repairs, args.retry_depth)

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        rows = list(pool.map(check, samples))
    if rule_digest() != rules:
        parser.error('Local audit rules changed during verification.')
    tally = {status: Counter(row['verdict'] for row in rows if row['library_status'] == status)
             for status in sorted({row['library_status'] for row in rows})}
    result = dict(ran_local_only=True, rules_sha256=rules, admission_writes=0,
                  sample_count=len(samples), tallies=tally, samples=rows)
    storage.atomic_write(args.report, json.dumps(result, indent=2).encode('utf-8'))
    print(json.dumps(tally))


if __name__ == '__main__':
    main()
