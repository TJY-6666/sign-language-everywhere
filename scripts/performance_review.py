"""Apply recording-specific corrections to the avatar preview."""

import json
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from scipy.ndimage import gaussian_filter1d

from reviewed_hand import apply_reviewed_keyframes


REVIEWS = Path(__file__).with_name("bim-reviews")


def find_review(source, gloss, images):
    for path in REVIEWS.glob("*.performance.json"):
        spec = json.loads(path.read_text(encoding="utf-8"))
        if spec["source"].rstrip("/") != source.rstrip("/") or spec["gloss"].casefold() != gloss.casefold():
            continue
        if spec["frame_count"] != len(images):
            raise ValueError("Reviewed recording has different timing; check the source and trim.")
        for i, expected in spec["reference_frames"].items():
            gray = cv2.cvtColor(images[int(i)], cv2.COLOR_BGR2GRAY)
            actual = cv2.resize(gray, (12, 12), interpolation=cv2.INTER_AREA)
            reference = np.frombuffer(bytes.fromhex(expected), dtype=np.uint8)
            if np.mean(np.abs(actual.ravel().astype(float) - reference)) > 5:
                raise ValueError(f"Reviewed recording differs at frame {i}; review this version separately.")
        return spec
    return None


def face_motion(images, spec):
    observations = []
    with mp.solutions.face_mesh.FaceMesh(max_num_faces=1) as mesh:
        for index, image in enumerate(images):
            result = mesh.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
            if not result.multi_face_landmarks:
                raise ValueError(f"Missing reviewed face at frame {index}.")
            h, w = image.shape[:2]
            p = np.array([[v.x*w, v.y*h, v.z*w] for v in result.multi_face_landmarks[0].landmark])
            axis, vertical = p[263] - p[33], p[152] - p[10]
            def aperture(top, bottom, inner, outer):
                return np.linalg.norm((p[top]-p[bottom])[:2]) / np.linalg.norm((p[outer]-p[inner])[:2])
            eyes = (aperture(159, 145, 33, 133) + aperture(386, 374, 263, 362)) / 2
            observations.append([np.arctan2(vertical[2], vertical[1]),
                                 np.arctan2(axis[2], axis[0]), -np.arctan2(axis[1], axis[0]), eyes])
    neutral = np.median(np.asarray(observations)[spec["neutral_frames"]], axis=0)
    values = gaussian_filter1d(np.array(observations), .7, axis=0, mode="nearest") - neutral
    # The mesh retains a gap even over a nearly closed eyelid. Use the reviewed
    # narrow-eye samples as the second calibration point for this actor.
    narrow_delta = -np.median(values[spec["narrow_eye_frames"], 3])
    if narrow_delta < .05:
        raise ValueError("Source eye calibration cannot distinguish open and narrowed eyes.")
    values[:, 3] = np.clip(-.93 * values[:, 3] / narrow_delta, 0, 1)
    return values


def apply_performance_review(clip, images, spec):
    # Keep the canonical source identity used by the reviewed hand samples.
    clip["source"], clip["gloss"] = spec["source"], spec["gloss"]
    hand = json.loads((REVIEWS / spec["hand_file"]).read_text(encoding="utf-8"))
    apply_reviewed_keyframes(clip, hand)
    # Dampen the depth jump as the actor brings the hand up from outside the crop.
    side = spec["cheek"]["side"]
    elbow, wrist = (3, 5) if side == "right" else (2, 4)
    arm = np.array([[f["pose"][elbow], f["pose"][wrist]] for f in clip["frames"]])
    smooth = gaussian_filter1d(arm, 2, axis=0, mode="nearest")
    tracked = [i for i, f in enumerate(clip["frames"]) if f[side] is not None]
    for i, f in enumerate(clip["frames"]):
        f["pose"][elbow], f["pose"][wrist] = smooth[i].round(6).tolist()
        if f[side] is not None:
            f[side] = (np.asarray(f[side]) + smooth[i, 1] - arm[i, 1]).round(6).tolist()
            fade = min(1, (i-tracked[0]+1)/4, (tracked[-1]-i+1)/4)
            if fade < 1:
                f[side + "TrackingWeight"] = fade
    face = face_motion(images, spec)
    start, end = spec["face_frames"]
    cheek = spec["cheek"]
    keys, weights, targets = np.array(cheek["keys"]).T
    for i, frame in enumerate(clip["frames"]):
        if start <= i <= end:
            pitch, yaw, roll, eyes = face[i].round(5)
            frame["head"] = {"pitch": pitch, "yaw": yaw, "roll": roll}
            frame["eyesClosed"] = eyes
        weight = float(np.interp(i, keys, weights))
        if weight:
            if frame[cheek["side"]] is None:
                raise ValueError(f"Reviewed contact missing hand at frame {i}")
            frame["cheekContact"] = {"side": cheek["side"], "point": cheek["point"], "weight": weight,
                                     "nearNose": float(np.interp(i, keys, targets))}
