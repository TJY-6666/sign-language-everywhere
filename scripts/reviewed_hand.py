"""Replay reviewed source hand samples, anchored at the existing body wrist."""

import numpy as np
from scipy.spatial.transform import Rotation, Slerp


PARENTS = [0, 1, 2, 3, 0, 5, 6, 7, 0, 9, 10, 11, 0, 13, 14, 15, 0, 17, 18, 19]


def blend_fingers(start, end, alpha):
    # Interpolating XYZ directly can shrink a rotating finger bone almost to zero.
    initial = start[1:] - start[PARENTS]
    final = end[1:] - end[PARENTS]
    length0 = np.linalg.norm(initial, axis=1, keepdims=True)
    length1 = np.linalg.norm(final, axis=1, keepdims=True)
    if np.any(length0 < 1e-8) or np.any(length1 < 1e-8):
        raise ValueError("Reviewed hand has a collapsed finger segment.")
    a, b = initial / length0, final / length1
    axis = np.cross(a, b)
    sine = np.linalg.norm(axis, axis=1, keepdims=True)
    cosine = np.sum(a * b, axis=1, keepdims=True)
    turn = np.arctan2(sine, cosine)
    axis /= np.maximum(sine, 1e-10)
    for j in np.flatnonzero(((sine < 1e-10) & (cosine < 0)).ravel()):
        orthogonal = np.eye(3)[np.argmin(abs(a[j]))]
        axis[j] = np.cross(a[j], orthogonal)
        axis[j] /= np.linalg.norm(axis[j])
    lengths = (1 - alpha) * length0 + alpha * length1
    segments = lengths * Rotation.from_rotvec(alpha * turn * axis).apply(a)
    result = np.zeros((21, 3))
    for index, parent in enumerate(PARENTS, start=1):
        result[index] = result[parent] + segments[index - 1]
    return result


def palm_basis(hand):
    along = hand[9] - hand[0]
    length = np.linalg.norm(along)
    if length < 1e-8:
        raise ValueError("Degenerate reviewed hand length.")
    along /= length
    across = hand[5] - hand[17]
    across -= np.dot(across, along) * along
    width = np.linalg.norm(across)
    if width < 1e-8:
        raise ValueError("Degenerate reviewed hand orientation.")
    across /= width
    return np.column_stack((across, along, np.cross(across, along))), length


def apply_reviewed_keyframes(clip, spec):
    """Interpolate hand pose and palm rotation separately between reviewed frames."""
    frames = clip["frames"]
    if (clip["format"] != "landmarks-v1" or clip["source"] != spec["source"]
            or clip["gloss"] != spec["gloss"] or clip["fps"] != spec["fps"]
            or len(frames) != spec["frameCount"] or spec["side"] not in ("left", "right")):
        raise ValueError("Reviewed hand samples do not match this source clip.")
    side = spec["side"]
    wrist_index = 4 if side == "left" else 5
    samples = spec["keys"]
    keys = [item["frame"] for item in samples]
    if (len(keys) < 2 or keys != sorted(set(keys))
            or keys[0] < 0 or keys[-1] >= len(frames)):
        raise ValueError("Invalid reviewed hand keyframe interval.")

    bases, shapes = [], []
    existing_lengths = [palm_basis(np.asarray(f[side], dtype=float))[1]
                        for f in frames[keys[0]:keys[-1]+1] if f.get(side) is not None]
    if not existing_lengths:
        raise ValueError("No measured palm scale in the reviewed interval.")
    scale = np.median(existing_lengths)
    for item in samples:
        frame = frames[item["frame"]]
        if "sourcePoints" in item:
            points = np.asarray(item["sourcePoints"], dtype=float) * [1, -1, -1]
        else:
            # The two boundary samples join the unchanged automatic motion.
            points = np.asarray(frame.get(side), dtype=float)
        if points.shape != (21, 3) or not np.isfinite(points).all():
            raise ValueError("A reviewed hand needs 21 finite XYZ samples.")
        basis, length = palm_basis(points)
        bases.append(basis)
        shapes.append((points - points[0]) @ basis * (scale / length))
    turn = Slerp(keys, Rotation.from_matrix(bases))
    for k, (start, end) in enumerate(zip(keys, keys[1:])):
        for i in range(start, end + 1):
            alpha = (i - start) / (end - start)
            local = blend_fingers(shapes[k], shapes[k + 1], alpha)
            wrist = np.asarray(frames[i]["pose"][wrist_index])
            frames[i][side] = (turn(i).apply(local) + wrist).round(6).tolist()
    return clip
