"""Corroborate source hand landmarks using the converter's zoomed views."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import hashlib
import importlib
import json
from pathlib import Path
import sys

import cv2
import mediapipe as mp
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
converter = importlib.import_module('bim-video-to-landmarks')
storage = importlib.import_module('admit-bim-motion')
MARKERS = [0, 4, 8, 12, 16, 20]


def stable(hand):
    return hand and hand['label_agrees'] and hand['cost'] <= (.82 if hand.get('supporting_views', 0) >= 2 else .59)


def scan_wrist(image, row, side, detector):
    width = row['width']
    body = np.asarray(row['body'])[:, :2]
    wrist, elbow = body[side+4], body[side+2]
    direction = converter.unit(wrist-elbow)
    center = wrist+direction*.15*width
    if width < 36 or not np.all((center >= 0) & (center < image.shape[:2][::-1])):
        return []
    # Each crop changes scale or rotation and maps every landmark back to the original frame.
    upright = np.degrees(np.arctan2(direction[1], direction[0]))+90
    angles = (0, upright, -22, 22)
    size = 320
    candidates = []
    for angle, span, mirror in zip(angles, (.98,.88,.79,1.19), (False,True,False,True)):
        scale = size/(width*span)
        transform = cv2.getRotationMatrix2D(tuple(center), angle, scale)
        transform[:, 2] += size/2-center
        if mirror:
            transform[0] *= -1
            transform[0, 2] += size-1
        crop = cv2.warpAffine(image, transform, (size, size), borderMode=cv2.BORDER_REPLICATE)
        result = detector.process(cv2.cvtColor(crop,cv2.COLOR_BGR2RGB))
        if not result.multi_hand_landmarks:
            continue
        inverse = cv2.invertAffineTransform(transform)
        for hand, label in zip(result.multi_hand_landmarks, result.multi_handedness):
            label = label.classification[0]
            detected = 0 if (label.label == "Left") == mirror else 1
            if detected != side or label.score < .64:
                continue
            points = converter.landmarks(hand,size,size)
            if np.any(points[MARKERS,:2]<5) or np.any(points[MARKERS,:2]>size-6):
                continue
            points[:, :2] = points[:, :2] @ inverse[:, :2].T + inverse[:, 2]
            points[:, 2] /= scale
            distance = np.linalg.norm(points[0,:2]-wrist)/width
            if distance <= .24:
                turn, shape = converter.hand_frame(points*[1,-1,-1])
                candidates.append((turn,shape,2.7*distance+1-label.score,points[:,:2]))
    return candidates


def recover_wrists(paths, rows):
    changed = [0, 0]
    by_side = [[], []]
    with mp.solutions.hands.Hands(static_image_mode=True,model_complexity=1,max_num_hands=2,
                                 min_detection_confidence=.33) as detector:
        for path, row in zip(paths, rows):
            image = cv2.imread(str(path))
            if image is None:
                raise ValueError(f'Unable to decode locked source {path}')
            for side, choices in enumerate(by_side):
                hand = row['hands'][side]
                if stable(hand) or not row.get('body'):
                    choices.append([])
                    continue
                choices.append(scan_wrist(image,row,side,detector))
        for side, choices in enumerate(by_side):
            proposed = {}
            for i, (chosen, row) in enumerate(zip(converter.choose(choices),rows)):
                if chosen is None:
                    continue
                turn, shape, cost, points = chosen
                width = row['width']
                supporting = sum(option[2]<.78 and
                    np.max(np.linalg.norm(option[3][MARKERS]-points[MARKERS],axis=1))<.115*width
                    for option in choices[i])
                other = row['hands'][1-side]
                if supporting < 2 or (other and np.linalg.norm(points[0]-other['xy'][0])<.066*width):
                    continue
                proposed[i] = dict(xy=points.round(4).tolist(),spatial=turn.apply(shape).round(4).tolist(),
                                   cost=float(cost),label_agrees=True,supporting_views=int(supporting))
            for i, hand in proposed.items():
                neighbors = [proposed.get(j,rows[j]['hands'][side])
                             for j in (i-2,i-1,i+1,i+2) if 0<=j<len(rows)]
                if not any(stable(h) and np.linalg.norm(np.subtract(h['xy'][0],hand['xy'][0]))<.145*rows[i]['width']
                           for h in neighbors):
                    continue
                rows[i]['hands'][side] = hand
                changed[side] += 1
    return changed


def recover_expanded(frames, rows):
    """Try alternative camera crops and retain hand landmarks backed by several views."""
    tracked = converter.detect(frames, recovered=[[], []])
    changed = [0, 0]
    for n in (0, 1):
        choices = [candidates[n] for _, candidates in tracked]
        chosen = converter.choose(choices)
        for i, row in enumerate(rows):
            prior = row['hands'][n]
            if chosen[i] is None or row['width'] < 32 or (prior and prior['cost'] < .50 and prior['label_agrees']):
                continue
            turn, shape, cost, points = chosen[i]
            width = row['width']
            if cost > .80 or np.linalg.norm(points[0] - np.asarray(row['body'])[n+4,:2]) > .255*width:
                continue
            agreeing = [option for option in choices[i] if option[2] < .92 and
                        np.max(np.linalg.norm(option[3][[0,4,8,12,16,20]] - points[[0,4,8,12,16,20]], axis=1)) < .14*width]
            if len(agreeing) < 2:
                continue
            other = row['hands'][1-n]
            if other is not None and np.linalg.norm(points[0]-other['xy'][0]) < .060*width:
                continue
            row['hands'][n] = dict(xy=points.round(4).tolist(), spatial=turn.apply(shape).round(4).tolist(),
                                   cost=float(cost), label_agrees=True, supporting_views=len(agreeing))
            changed[n] += 1

    face_indices = (33,263,61,291,152,199,50,101,280,330,136,150,365,379)
    for row, face in zip(rows, converter.facial_observations(frames)):
        if face is not None and not row.get('face'):
            row['face'] = face[list(face_indices)].round(4).tolist()
    return changed


def rescan(item):
    source, observed, destination, target_wrists = item
    cv2.setNumThreads(1)
    old = storage.read(observed)
    rows = old['rows']
    paths = [source / f'frame{i:03}.jpg' for i in range(len(rows))]
    digest = hashlib.sha256()
    frames = []
    for path in paths:
        data = path.read_bytes()
        digest.update(hashlib.sha256(data).digest())
        if not target_wrists:
            frames.append(cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR))
    if old['source_sha256'] != digest.hexdigest() or any(f is None for f in frames):
        raise ValueError(f'Invalid locked source {source.name}')

    if target_wrists:
        changed = recover_wrists(paths, rows)
        storage.atomic_write(destination,json.dumps(dict(old, wrist_crop_recovered=changed),allow_nan=False).encode('utf-8'))
        return source.name,changed

    changed = recover_expanded(frames, rows)
    storage.atomic_write(destination,json.dumps(dict(old, expanded_hands=changed),allow_nan=False).encode('utf-8'))
    return source.name,changed


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sources', type=Path)
    parser.add_argument('observations', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('ids', nargs='+')
    parser.add_argument('--target-wrists', action='store_true')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    jobs = [(args.sources/key,args.observations/(key+'.json'),args.output/(key+'.json'),args.target_wrists)
            for key in args.ids]
    if args.target_wrists:
        for name,changed in map(rescan,jobs):
            print(name,*changed,flush=True)
    else:
        with ProcessPoolExecutor(max_workers=4) as pool:
            for name,changed in pool.map(rescan,jobs):
                print(name,*changed,flush=True)
