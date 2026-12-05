"""Convert sustained source-image measurements into bounded avatar fit targets."""

import json
from pathlib import Path
import subprocess
import numpy as np

from reviewed_hand import blend_fingers, palm_basis


FINGERS = (5, 9, 13, 17)
TIPS = (4, 8, 12, 16, 20)
FOLDED_ANGLES = np.deg2rad([[79, 157, 194], [82, 160, 194], [85, 164, 194], [88, 168, 194]])
FOLDED_FAN = (-.23, .074, .136)
EYES = {"right_eye": (33, 130, 145, 246, 7, 163, 226, 111),
        "left_eye": (263, 359, 374, 466, 249, 390, 446, 340)}


def runs(values):
    groups = []
    for i in values:
        if groups and groups[-1][1] == i - 1:
            groups[-1][1] = i
        else:
            groups.append([i, i])
    return groups


def support(known, minimum=3):
    """Fade geometric constraints into and out of consecutive observed frames."""
    weights = {}
    for first, last in runs(i for i, supported in enumerate(known) if supported):
        if last - first + 1 >= minimum:
            for i in range(first, last + 1):
                weights[i] = min(1., (i - first + 1) / 3, (last - i + 1) / 3)
    return weights


def describe_hand(choice):
    if choice is None:
        return None
    xy = choice[3]
    palm = np.linalg.norm(xy[9] - xy[0])
    bases = np.linalg.norm(xy[list(FINGERS)] - xy[0], axis=1)
    if palm < 4 or np.any(bases < 4):
        return None
    ratios = np.linalg.norm(xy[[index + 3 for index in FINGERS]] - xy[list(FINGERS)], axis=1) / bases
    return xy, float(np.linalg.norm(xy[5] - xy[17]) / palm), ratios


def curl_fingers(hand, strength):
    basis, _ = palm_basis(hand)
    local = (hand - hand[0]) @ basis
    bent = local.copy()
    # Anatomical palm side follows the existing observed curls. Keep the
    # thumb and the measured phalanx lengths.
    tips = [index + 3 for index in FINGERS]
    direction = np.sign(np.median(local[tips, 2] - local[list(FINGERS), 2]))
    if not direction:
        return hand
    for start in FINGERS:
        palm_ray = local[start] - local[0]
        proximal, middle = np.diff(local[start:start+3], axis=0)
        segments = (palm_ray, proximal, middle)
        norms = [np.linalg.norm(segment) for segment in segments]
        if min(norms) < 1e-8:
            continue
        bend = sum(np.arccos(np.clip(a @ b / (m*n), -1, 1))
                   for a, b, m, n in zip(segments, segments[1:], norms, norms[1:]))
        if bend >= np.radians(130):
            continue
        for index, angle in enumerate(np.radians([60, 126, 174]), start):
            length = np.linalg.norm(local[index+1] - local[index])
            bent[index+1] = bent[index] + length * np.array([0, np.cos(angle), direction * np.sin(angle)])
    return blend_fingers(local, bent, strength) @ basis.T + hand[0]


def visible_fist(xy):
    """Require each visible finger to turn back; short projected fingers alone are ambiguous."""
    if xy is None:
        return False
    xy = np.asarray(xy)
    palm = np.linalg.norm(xy[9] - xy[0])
    if palm < 9:
        return False
    base = xy[list(FINGERS)]
    joint = xy[[i + 1 for i in FINGERS]]
    tip = xy[list(TIPS[1:])]
    thumb_gap = np.linalg.norm(tip - xy[4], axis=1) / palm
    if thumb_gap[0] < .28 and thumb_gap[0] + .08 < np.min(thumb_gap[1:]):
        return False
    first, return_path = joint - base, tip - joint
    lengths = np.linalg.norm(first, axis=1) * np.linalg.norm(return_path, axis=1)
    if np.any(lengths < (.10 * palm)**2):
        return False
    curl = np.sum(first * return_path, axis=1) / lengths
    compactness = np.linalg.norm(tip - base, axis=1) / palm
    return bool(np.max(compactness) < .72 and np.median(compactness) < .56
                and np.max(curl) < .06 and np.median(curl) < -.38)


def fist_underfolded(hand, side):
    if hand is None:
        return False
    points = np.asarray(hand)
    try:
        basis, _ = palm_basis(points)
    except ValueError:
        return False
    fingers = points[[i + 1 for i in FINGERS]] - points[list(FINGERS)]
    lengths = np.linalg.norm(fingers, axis=1)
    if np.min(lengths) < 1e-6:
        return False
    palmward = (fingers @ basis[:, 2]) / lengths * (1 if side == "right" else -1)
    return bool(np.count_nonzero(palmward < .53) >= 2)


def restore_fist_spans(frames, side, visible):
    """Restore palmward flexion while preserving the thumb and measured finger lengths."""
    sign = 1 if side == "right" else -1
    edits = []
    for start, end in runs(i for i, seen in enumerate(visible) if seen and frames[i][side] is not None):
        if end - start < 3:
            continue
        interval = range(start, end + 1)
        wrong = sum(fist_underfolded(frames[i][side], side) for i in interval)
        if wrong < max(3, len(interval) * .6):
            continue
        applied = []
        for i in interval:
            frame = frames[i]
            hand = np.asarray(frame[side])
            try:
                basis, _ = palm_basis(hand)
                local = (hand - hand[0]) @ basis
                folded = local.copy()
                for base, angles in zip(FINGERS, FOLDED_ANGLES):
                    for part, (angle, x) in enumerate(zip(angles, FOLDED_FAN)):
                        joint = base + part
                        length = np.linalg.norm(local[joint + 1] - local[joint])
                        yz = np.sqrt(1 - x*x)
                        folded[joint + 1] = folded[joint] + length * np.array(
                            [x, yz * np.cos(angle), sign * yz * np.sin(angle)])
                weight = min(1., (i-start+1)/3, (end-i+1)/3)
                result = blend_fingers(local, folded, weight) @ basis.T + hand[0]
            except ValueError:
                continue
            result[[0,1,2,3,4,*FINGERS]] = hand[[0,1,2,3,4,*FINGERS]]
            frame[side] = result.tolist()
            applied.append(i)
        edits.extend({"rule": "fold-four-fingers", "side": side, "frames": [a,b]}
                     for a,b in runs(applied))
    return edits


def apply_visible_fists(frames, tracks, arm_scale=None):
    previous = [frame.copy() for frame in frames]
    edits = [edit for side, track in tracks.items() for edit in
             restore_fist_spans(frames, side, [visible_fist(xy) for xy in track])]
    if not edits:
        return [], []
    spans = []
    for edit in edits:
        start, end = edit["frames"]
        side = edit["side"]
        spans.append(dict(side=side, start=start,
                          targets=[np.asarray(xy).tolist() for xy in tracks[side][start:end+1]]))
    process = subprocess.run(["node", str(Path(__file__).with_name("bim-fist-projection-guard.mjs"))],
        input=json.dumps(dict(frames=frames, previous=previous, armScale=arm_scale, spans=spans), allow_nan=False),
        text=True, capture_output=True, check=True)
    kept, rejected = [], []
    for edit, score in zip(edits, json.loads(process.stdout), strict=True):
        edit.update(score)
        if score["accepted"]:
            kept.append(edit)
            continue
        side = edit["side"]
        start, end = edit["frames"]
        for i in range(start, end+1):
            frames[i][side] = previous[i][side]
        rejected.append(edit)
    return kept, rejected


def eye_candidate(face, hand):
    if face is None or hand is None:
        return None
    width = np.linalg.norm(face[33] - face[263])
    if width < 10:
        return None
    xy, _, ratios = hand
    choices = []
    for region, landmarks in EYES.items():
        for tip, ratio in zip(TIPS[1:], ratios):
            if ratio >= .55:
                distance = np.min(np.linalg.norm(xy[tip] - face[list(landmarks)], axis=1))
                choices.append((distance / width, region, tip))
    if not choices:
        return None
    distance, region, tip = min(choices)
    if distance > .36:
        return None
    # Map the observed point in an eye-aligned image plane. It stays in front
    # of the rig face; source depth remains unknown.
    center = (face[33] + face[263]) / 2
    across = (face[263] - face[33]) / width
    upward = np.array([across[1], -across[0]])
    offset = xy[tip] - center
    target = np.array([offset @ across, offset @ upward]) * .172 / width
    return region, tip, np.clip(target, [-.155, -.105], [.155, .085])


def image_fit(motion, observations, chosen, faces):
    """Annotate the visual fit and return comparable source projection evidence."""
    evidence = [{} for _ in motion]
    for column, side in enumerate(("left", "right")):
        hands = [describe_hand(choice) for choice in chosen[column]]
        wrist_ok = []
        for i, (body, _) in enumerate(observations):
            shoulder = np.linalg.norm(body[0, :2] - body[1, :2])
            wrist_ok.append(hands[i] is not None and motion[i][side] is not None and shoulder >= 15
                            and np.linalg.norm(hands[i][0][0] - body[4+column, :2]) < .26 * shoulder)
        for i, weight in support(wrist_ok).items():
            body, _ = observations[i]
            scale = np.array([.45, -.45]) / np.linalg.norm(body[0, :2] - body[1, :2])
            center = body[:2, :2].mean(axis=0)
            x, y = (body[4+column, :2] - center) * scale
            if abs(x) <= .78 and abs(y) <= .60:
                evidence[i].setdefault("wrists", {})[side] = [round(x, 5), round(y, 5), weight]
                elbow = ((body[2+column, :2] - center) * scale).round(5)
                if abs(elbow[0]) <= .78 and abs(elbow[1]) <= .60:
                    evidence[i].setdefault("elbows", {})[side] = [*elbow.tolist(), weight]

        narrow_candidates = [hand is not None and hand[1] < .45 and np.median(hand[2]) > .65 for hand in hands]
        for i, candidate in enumerate(narrow_candidates):
            if candidate:
                evidence[i].setdefault("palm_candidates", {})[side] = True
        narrow = support(narrow_candidates)
        for i, weight in narrow.items():
            if motion[i][side] is not None:
                evidence[i].setdefault("palms", {})[side] = [round(hands[i][1], 5), weight]

        # Compact images are ambiguous in any single frame. Require repeated
        # evidence covering each finger so a stable extended index stays free.
        compact = np.array([hand[2] if hand is not None else np.full(4, np.nan) for hand in hands])
        for i, hand in enumerate(hands):
            window = compact[max(0, i-4):i+5]
            valid = window[np.isfinite(window).all(axis=1)]
            if hand is None or motion[i][side] is None or len(valid) < 5:
                continue
            median = np.median(valid, axis=0)
            if np.sort(median)[2] < .56 and np.median(median) < .48 and np.sum(np.max(valid, axis=1) < .68) >= 3:
                evidence[i].setdefault("compact", {})[side] = round(float(np.median(median)), 5)
                if np.max(median) < .62 and np.median(median) < .39 and np.median(hand[2]) < .66:
                    evidence[i].setdefault("compact_supported", {})[side] = True
        compact_weights = support([side in frame.get("compact_supported", {}) for frame in evidence])
        for i, weight in compact_weights.items():
            evidence[i].setdefault("curl", {})[side] = .78 * weight

        eyes = [eye_candidate(face, hand) for face, hand in zip(faces, hands)]
        for i, candidate in enumerate(eyes):
            if candidate is not None:
                evidence[i].setdefault("eye_candidates", {})[side] = True
        for region in EYES:
            for point in TIPS[1:]:
                match = [candidate is not None and candidate[:2] == (region, point) for candidate in eyes]
                for i, weight in support(match).items():
                    if motion[i][side] is not None:
                        evidence[i].setdefault("eyes", {})[side] = [
                            region, point, *np.round(eyes[i][2], 5).tolist(), weight
                        ]

    for i, frame in enumerate(motion):
        data = evidence[i]
        first, second = (describe_hand(side[i]) for side in chosen)
        if first is not None and second is not None and frame["left"] is not None and frame["right"] is not None:
            left, right = first[0], second[0]
            delta = left[:, None, :] - right[None, :, :]
            gap = np.min(np.linalg.norm(delta, axis=-1))
            palm = (np.linalg.norm(left[9] - left[0]) + np.linalg.norm(right[9] - right[0])) / 2
            if gap <= .33 * palm:
                data["hand_gap"] = round(float(gap / palm), 5)
    for i, weight in support(["hand_gap" in data for data in evidence], minimum=2).items():
        evidence[i]["hands"] = max(.35, weight)
    for frame, data in zip(motion, evidence):
        fit = {key: value for key, value in data.items() if key in ("wrists", "elbows", "palms", "eyes", "hands")}
        if fit:
            frame["imageFit"] = fit
        for side, weight in data.get("curl", {}).items():
            hand = np.asarray(frame[side])
            try:
                frame[side] = curl_fingers(hand, weight).round(6).tolist()
            except ValueError:
                # Degenerate detected phalanges are left for the diagnostic.
                pass
    tracks = {side: [hand[3] if hand else None for hand in track] for side, track in zip(("left", "right"), chosen)}
    kept, _ = apply_visible_fists(motion, tracks)
    for edit in kept:
        start, end = edit["frames"]
        for i in range(start, end+1):
            evidence[i].setdefault("four_fingers_folded", {})[edit["side"]] = True
    return evidence
