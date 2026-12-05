"""Bake AI-reviewed, shoulder-relative screen targets into a separate landmarks clip."""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from scipy.optimize import least_squares


def interpolate(keys, frame):
    table = np.asarray(keys, dtype=float)
    return np.array([np.interp(frame, table[:, 0], v) for v in table[:, 1:].T])


def fit_arm(shoulder, targets, lengths, previous, front):
    def joints(directions):
        unit = directions.reshape(2, 3)
        return shoulder + np.cumsum(lengths[:, None] * unit, axis=0)

    def residual(directions):
        unit = directions.reshape(2, 3)
        world = joints(directions)
        projected = world[:, :2] * 2.65 / (2.65 - world[:, 2:])
        return np.r_[((projected - targets) * [[1, 1], [1.5, 1.5]]).ravel(),
                     4 * (np.linalg.norm(unit, axis=1) - 1),
                     .009 * (directions - previous), .012 * (world[:, 2] - [.035, .15]),
                     .45 * np.minimum(world[:, 2] + .07, 0),
                     2 * np.minimum(world[:, 2] - front, 0)]

    solution = least_squares(residual, previous, max_nfev=70).x.reshape(2, 3)
    solution /= np.linalg.norm(solution, axis=1)[:, None]
    return joints(solution), solution.ravel()


def repair(clip, guide):
    lengths = np.array([.28, .25]) * guide["armScale"]
    clip["armScale"] = guide["armScale"]
    previous = {s: np.array([0., -.99, .1, 0., -.95, .3]) for s in ("left", "right")}
    for i, frame in enumerate(clip["frames"]):
        pose = np.array(frame["pose"])
        updated = pose.copy()
        for j, side in enumerate(("left", "right")):
            control = guide.get(side)
            depth = guide.get(side + "_front")
            if guide.get("localized") and not any(
                keys and keys[0][0] <= i <= keys[-1][0] for keys in (control, depth)
            ):
                continue
            if guide.get("localized") and control and not depth and interpolate(control, i)[0] == 0:
                continue
            sign = 1 if j == 0 else -1
            shoulder = np.array([sign*.225, .03, 0])
            width = max(.22, np.linalg.norm(pose[0,:2]-pose[1,:2]))
            targets = (pose[[j+2,j+4],:2] - pose[:2,:2].mean(axis=0)) * .45 / width
            targets[:,1] += .03
            if guide.get("localized"):
                deltas = np.diff(pose[[j, j+2, j+4]], axis=0)
                norms = np.linalg.norm(deltas, axis=1)
                if np.all(norms > 1e-8):
                    directions = deltas / norms[:, None]
                    baseline = shoulder + np.cumsum(lengths[:, None] * directions, axis=0)
                    targets = baseline[:, :2] * 2.65 / (2.65 - baseline[:, 2:])
                    if any(keys and i == keys[0][0] for keys in (control, depth)):
                        previous[side] = directions.ravel()
            if control:
                weight, ex, ey, wx, wy = interpolate(control, i)
                targets = (1-weight)*targets + weight*np.array([[ex,ey],[wx,wy]])
            front = interpolate(depth, i) if depth else np.array([-.20, -.20])
            positions, previous[side] = fit_arm(shoulder, targets, lengths, previous[side], front)
            updated[[j+2,j+4]] = positions - shoulder + pose[j]
            if frame[side] is not None:
                hand = np.array(frame[side])
                frame[side] = (hand-hand[0]+updated[j+4]).round(6).tolist()
            if guide.get("localized") and frame.get("imageFit"):
                frame["imageFit"].pop("hands", None)
                for field in ("wrists", "elbows", "eyes"):
                    frame["imageFit"].get(field, {}).pop(side, None)
        if not guide.get("localized") or not np.array_equal(updated, pose):
            frame["pose"] = updated.round(6).tolist()
        # The revised pose already encodes the projection. Reapplying the old
        # wrist/eye fit would pull the hand back to the rejected position.
        fit = frame.get("imageFit", {})
        if not guide.get("localized"):
            frame.pop("imageFit", None)
            if "palms" in fit:
                frame["imageFit"] = {"palms": fit["palms"]}
        if "head" in guide and (
            not guide.get("localized") or guide["head"][0][0] <= i <= guide["head"][-1][0]
        ):
            pitch, roll, yaw, brow, eyes = interpolate(guide["head"], i)
            frame.update(head=dict(pitch=pitch, roll=roll, yaw=yaw), browFurrow=brow, eyesClosed=eyes)
        mouth = guide.get("mouth")
        if mouth and mouth[0][0] <= i <= mouth[-1][0]:
            purse, frown = interpolate(mouth, i)
            frame.update(lipPurse=purse, mouthFrown=frown)
    for side, index in guide.get("reviewed_single_frame_gaps", []):
        if side not in ("left", "right") or not 0 < index < len(clip["frames"]) - 1:
            raise ValueError("Invalid single-frame hand repair")
        before, missing, after = clip["frames"][index-1:index+2]
        if missing[side] is not None or before[side] is None or after[side] is None:
            raise ValueError("Hand repair needs two visible neighbouring hands")
        start, end = np.array(before[side]), np.array(after[side])
        wrist = np.array(missing["pose"][4 if side == "left" else 5])
        missing[side] = (wrist + (start-start[0]+end-end[0])/2).round(6).tolist()
        missing[side+"TrackingWeight"] = min(before.get(side+"TrackingWeight", 1),
                                             after.get(side+"TrackingWeight", 1))
    clip["reviewStatus"] = "ai_repair_candidate"
    return clip


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for arg in ("input", "guide", "output"):
        p.add_argument(arg, type=Path)
    args = p.parse_args()
    if args.input.resolve() == args.output.resolve():
        p.error("Use a separate output for the repaired version")
    raw = args.input.read_bytes()
    guide = json.loads(args.guide.read_text(encoding="utf-8"))
    if guide["input_sha256"] != hashlib.sha256(raw).hexdigest():
        p.error("Review guide belongs to another clip")
    clip = repair(json.loads(raw), guide)
    args.output.write_text(json.dumps(clip, separators=(",", ":"), allow_nan=False)+"\n", encoding="utf-8")
