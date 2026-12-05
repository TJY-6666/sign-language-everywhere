"""Convert BIM video with MediaPipe or apply reviewed hand keyframes to a clip."""

import argparse
from copy import deepcopy
import json
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile

import cv2
import mediapipe as mp
import numpy as np
from scipy.ndimage import gaussian_filter1d, median_filter
from scipy.spatial.transform import Rotation, Slerp


FPS = 20
BODY_POINTS = [11, 12, 13, 14, 15, 16]
SHAPE_TOLERANCE = .18  # Root-mean-square landmark error in palm lengths.
MAX_GAP = FPS // 2
FINGERTIPS = (4, 8, 12, 16, 20)
FACE_REGIONS = {
    "right_eye": (33, 130, 145), "left_eye": (263, 359, 374),
    "right_cheek": (50, 101), "left_cheek": (280, 330),
    "right_mouth_corner": (61,), "left_mouth_corner": (291,),
    "chin": (152, 199),
}
VIEWS = [(0, 1, False, 0), (0, 1.6, False, 0), (0, 1.6, True, 0),
         (-14, 1.6, False, 0), (14, 1.6, False, 0), (0, 2, False, 0),
         (-22, 1.8, True, -.24), (22, 1.8, True, -.24), (0, 1.8, False, .24)]


def video_frames(source):
    if source.is_dir():
        return [cv2.imread(str(path)) for path in sorted(source.glob("frame*.jpg"))]
    capture = cv2.VideoCapture(str(source))
    try:
        rate = capture.get(cv2.CAP_PROP_FPS)
        if not np.isfinite(rate) or rate <= 0:
            raise ValueError("Could not read the source video frame rate.")
        frames = []
        index = 0
        while len(frames) <= 301:
            ok, frame = capture.read()
            if not ok:
                break
            while len(frames) <= 301 and round(len(frames) * rate / FPS) == index:
                frames.append(frame)
            index += 1
        return frames
    finally:
        capture.release()


def landmarks(value, width, height):
    return np.array([[p.x * width, p.y * height, p.z * width] for p in value.landmark])


def unit(vector):
    return vector / max(np.linalg.norm(vector), 1e-9)


def hand_frame(points):
    along = unit(points[9] - points[0])
    across = points[5] - points[17]
    across = unit(across - np.dot(across, along) * along)
    basis = np.column_stack([across, along, np.cross(across, along)])
    return Rotation.from_matrix(basis), (points - points[0]) @ basis


def detect(frames, metric_depth=False, recovered=None):
    observations = []
    with mp.solutions.pose.Pose() as pose, mp.solutions.hands.Hands(
        static_image_mode=True, model_complexity=1, max_num_hands=2,
        min_detection_confidence=.27,
    ) as hands:
        for image in frames:
            height, width = image.shape[:2]
            image = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
            detection = pose.process(image)
            result = detection.pose_landmarks
            if result is None:
                raise ValueError(f"No body landmarks in frame {len(observations)}.")
            body = landmarks(result, width, height)[BODY_POINTS]
            if metric_depth:
                # Image-normalized z can put the wrist metres in front of a stationary face.
                # Keep observed screen positions; anchor metric body depth at the shoulders.
                if detection.pose_world_landmarks is None:
                    raise ValueError(f"Missing metric body pose at frame {len(observations)}")
                world = np.array([p.z for p in detection.pose_world_landmarks.landmark])[BODY_POINTS]
                shoulder_pixels = np.linalg.norm(body[0, :2] - body[1, :2])
                body[:, 2] = (world - world[:2].mean()) * shoulder_pixels / .37
            wrists = body[-2:, :2]
            midpoint = wrists.mean(axis=0)
            candidates = [[], []]
            shoulder_width = np.linalg.norm(body[0, :2] - body[1, :2])
            def search(center, angle, zoom, mirror, side_filter=None):
                transform = cv2.getRotationMatrix2D(tuple(center), angle, zoom)
                transform[:, 2] += [width / 2 - center[0], height / 2 - center[1]]
                if mirror:
                    transform[0] *= -1
                    transform[0, 2] += width - 1
                crop = cv2.warpAffine(image, transform, (width, height), borderMode=cv2.BORDER_REPLICATE)
                result = hands.process(crop)
                if not result.multi_hand_landmarks:
                    return
                inverse = cv2.invertAffineTransform(transform)
                for hand, handedness in zip(result.multi_hand_landmarks, result.multi_handedness):
                    label = handedness.classification[0]
                    side = 0 if (label.label == "Left") == mirror else 1
                    if side_filter is not None and side != side_filter:
                        continue
                    points = landmarks(hand, width, height)
                    points[:, :2] = points[:, :2] @ inverse[:, :2].T + inverse[:, 2]
                    points[:, 2] /= zoom
                    distance = np.linalg.norm(points[0, :2] - wrists[side]) / max(shoulder_width, 1)
                    if distance <= .48 and label.score >= .55:
                        rotation, shape = hand_frame(points * [1, -1, -1])
                        cost = 2.7 * distance + (1 - label.score)
                        candidates[side].append((rotation, shape, cost, points[:, :2]))
            for angle, zoom, mirror, shift in VIEWS:
                search(midpoint + [shift * shoulder_width, 0], angle, zoom, mirror)
            if recovered is not None:
                for side, wrist in enumerate(wrists):
                    if len(candidates[side]) < 2 and np.all(wrist >= 0) and np.all(wrist < [width, height]):
                        original = len(candidates[side])
                        for angle, mirror in ((0, False), (-18, True), (18, False)):
                            search(wrist, angle, 2.4, mirror, side)
                        if not original and candidates[side]:
                            recovered[side].append(len(observations))
            observations.append((body, candidates))
    return observations


def choose(candidates):
    chosen = [None] * len(candidates)
    available = [i for i, row in enumerate(candidates) if row]
    if not available:
        return chosen
    scores = []
    for i in available:
        row = candidates[i]
        orientations = [option[0] for option in row]
        scores.append(np.array([cost + .7 * np.median(
            sorted((rotation.inv() * other).magnitude() for other in orientations)[:max(2, len(row) // 2)]
        ) for rotation, _, cost, _ in row]))
    totals = scores[0]
    history = []
    for i, j, score in zip(available, available[1:], scores[1:]):
        switches = np.array([[(a[0].inv() * b[0]).magnitude() for a in candidates[i]] for b in candidates[j]])
        totals = totals + switches * (1.6 / np.sqrt(j - i))
        parents = totals.argmin(axis=1)
        totals = score + totals[np.arange(len(score)), parents]
        history.append(parents)
    index = totals.argmin()
    for i, parents in zip(reversed(available[1:]), reversed(history)):
        chosen[i] = candidates[i][index]
        index = parents[index]
    chosen[available[0]] = candidates[available[0]][index]
    return chosen


def local_shape(item):
    shape = item[1]
    return shape / max(shape[9, 1], 1)


def shape_distance(a, b):
    return np.linalg.norm(a - b) / np.sqrt(len(a))


def handshape_presets(chosen, reliable, conservative=True):
    groups, centers = {}, {}
    for i in reliable:
        shape = local_shape(chosen[i])
        matches = centers if not conservative else {
            name: center for name, center in centers.items()
            if all(shape_distance(shape, sample) < SHAPE_TOLERANCE for sample in groups[name])
        }
        name = nearest_preset(shape, matches) or f"sample-{len(groups) + 1}"
        groups.setdefault(name, []).append(shape)
        centers[name] = np.median(groups[name], axis=0)
    return {name: centers[name] for name, samples in groups.items() if len(samples) >= 3}


def spans(indices):
    runs = []
    for i in sorted(set(map(int, indices))):
        if runs and i == runs[-1][1] + 1:
            runs[-1][1] = i
        else:
            runs.append([i, i])
    return runs


def nearest_preset(shape, presets):
    if not presets:
        return None
    distance, name = min((shape_distance(shape, template), name)
                         for name, template in presets.items())
    return name if distance < SHAPE_TOLERANCE else None


def hold_across_occlusion(chosen, uncertain, reliable, presets, conservative=True):
    """Keep a shape through a short gap only if reliable samples on both sides agree."""
    held = {}
    keys = {i: nearest_preset(local_shape(chosen[i]), presets)
            for i in reliable}
    for start, end in spans(uncertain):
        before = reliable[reliable < start]
        after = reliable[reliable > end]
        if not len(before) or not len(after) or after[0] - before[-1] > MAX_GAP:
            continue
        name = keys[before[-1]]
        if name and name == keys[after[0]]:
            if conservative:
                a, b = (local_shape(chosen[j]) for j in (before[-1], after[0]))
                if shape_distance(a, b) >= SHAPE_TOLERANCE:
                    continue
                if any(chosen[i] is not None
                       and min(shape_distance(local_shape(chosen[i]), bound) for bound in (a, b)) >= SHAPE_TOLERANCE
                       for i in range(start, end + 1)):
                    continue
            held.update(dict.fromkeys(range(start, end + 1), name))
    return held


def hand_track(observations, side, motion, scale, conservative=True):
    candidates = [sides[side] for _, sides in observations]
    chosen = choose(candidates)
    available = np.array([i for i, item in enumerate(chosen) if item is not None])
    if not len(available):
        return chosen, [], [], [], []
    palm_length = np.median([chosen[i][1][9, 1] for i in available])
    palm_keys, shape_keys = [], []
    for i in available:
        row = candidates[i]
        winner = chosen[i]
        if sum((winner[0].inv() * option[0]).magnitude() < .55 for option in row) >= 2 and winner[2] <= .90:
            palm_keys.append(i)
        if sum(shape_distance(local_shape(winner), local_shape(option)) < SHAPE_TOLERANCE
               for option in row) >= 2 and winner[2] <= .77:
            shape_keys.append(i)

    active = range(available[0], available[-1] + 1)
    shape_uncertain = set(active).difference(shape_keys)
    palm_uncertain = set(active).difference(palm_keys)
    presets = handshape_presets(chosen, shape_keys, conservative)
    matched = {i: nearest_preset(local_shape(chosen[i]), presets) for i in shape_keys}
    held = hold_across_occlusion(chosen, shape_uncertain, np.array(shape_keys), presets, conservative)
    palm_keys = np.array(palm_keys)
    interpolate = (Slerp(palm_keys, Rotation.concatenate([chosen[i][0] for i in palm_keys]))
                   if len(palm_keys) >= 2 else None)
    used, shapes, rotations = [], {}, {}
    field = ("left", "right")[side]
    for i in active:
        before = available[available <= i][-1]
        after = available[available >= i][0]
        if after - before > MAX_GAP:
            continue
        if conservative and chosen[i] is None:
            lower = palm_keys[palm_keys < i]
            upper = palm_keys[palm_keys > i]
            if i not in held or not len(lower) or not len(upper) or upper[0] - lower[-1] > MAX_GAP:
                held.pop(i, None)
                continue
        t = (i - before) / max(after - before, 1)
        a, b = (local_shape(chosen[j]) for j in (before, after))
        shape = a * (1 - t) + b * t
        name = held.get(i) or matched.get(i)
        if name:
            # Ease in or out where the signer may be changing shape.
            neighbors = sum((held.get(j) or matched.get(j)) == name for j in (i - 1, i + 1))
            weight = 1 if i in held else (.4 * neighbors if not conservative or neighbors == 2 else 0)
            shape = (1 - weight) * shape + weight * presets[name]
            if weight:
                used.append((i, name))
        rotation = chosen[before][0]
        if before != after:
            turn = rotation.inv() * chosen[after][0]
            rotation = rotation * Rotation.from_rotvec(turn.as_rotvec() * t)
        if interpolate is not None and palm_keys[0] <= i <= palm_keys[-1]:
            lower = palm_keys[palm_keys <= i][-1]
            upper = palm_keys[palm_keys >= i][0]
            if upper - lower <= MAX_GAP and (not conservative or upper == lower or i in held):
                rotation = interpolate(i)
        shapes[i], rotations[i] = shape, rotation

    for first, last in spans(shapes):
        indices = range(first, last + 1)
        local = median_filter(np.array([shapes[i] for i in indices]), size=(3, 1, 1), mode="nearest")
        quats = np.array([rotations[i].as_quat() for i in indices])
        for j in range(1, len(quats)):
            if quats[j - 1] @ quats[j] < 0:
                quats[j] *= -1
        turns = Rotation.from_quat(gaussian_filter1d(quats, .75, axis=0, mode="nearest"))
        for i, shape, rotation in zip(indices, local, turns):
            if conservative or i in held:
                shape = shapes[i]
            if conservative:
                rotation = rotations[i]
            wrist = np.array(motion[i]["pose"][side + 4])
            motion[i][field] = (rotation.apply(shape * palm_length * scale) + wrist).round(6).tolist()
    return chosen, spans(palm_uncertain), used, spans(shape_uncertain.difference(held)), spans(held)


def contacts_to_review(observations, left, right, tracked_only=False):
    possible = []
    for i, (a, b) in enumerate(zip(left, right)):
        body, _ = observations[i]
        shoulder_width = np.linalg.norm(body[0, :2] - body[1, :2])
        if a is None or b is None:
            if tracked_only:
                continue
            tracked = a if a is not None else b
            if tracked is not None:
                wrist = body[5 if a is not None else 4, :2]
                if np.min(np.linalg.norm(tracked[3] - wrist, axis=1)) < .33 * shoulder_width:
                    possible.append(i)
            continue
        pa, pb = a[3], b[3]
        palm = (np.linalg.norm(pa[9] - pa[0]) + np.linalg.norm(pb[9] - pb[0])) / 2
        distance = np.min(np.linalg.norm(pa[:, None, :] - pb[None, :, :], axis=-1))
        if distance <= .33 * palm:
            possible.append(i)
    # A single camera's image-space overlap is a candidate, never proof of contact.
    return [run for run in spans(possible) if run[1] - run[0] >= 1]


def facial_observations(frames):
    with mp.solutions.face_mesh.FaceMesh(max_num_faces=1) as mesh:
        for image in frames:
            result = mesh.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
            face = result.multi_face_landmarks
            yield landmarks(face[0], image.shape[1], image.shape[0])[:, :2] if face else None


def face_proximity_to_review(faces, left, right):
    observations = {}
    missing = []
    for i, (face, *hands) in enumerate(zip(faces, left, right)):
        if face is None:
            missing.append(i)
            continue
        eye_span = np.linalg.norm(face[33] - face[263])
        if eye_span < 1:
            missing.append(i)
            continue
        for side, tracked in zip(("left", "right"), hands):
            if tracked is None:
                continue
            tips = tracked[3][list(FINGERTIPS)]
            distances = [(float(np.min(np.linalg.norm(tips[:, None, :] - face[list(points)], axis=2))), region)
                         for region, points in FACE_REGIONS.items()]
            distance, region = min(distances)
            if distance <= .17 * eye_span:
                observations.setdefault((side, region), []).append(i)
    candidates = [
        {"hand": side, "region": region, "frames": [first, last]}
        for (side, region), frames in observations.items()
        for first, last in spans(frames) if last > first
    ]
    return sorted(candidates, key=lambda candidate: candidate["frames"]), spans(missing)


def apply_reviewed_hand_span(clip, review):
    """Reuse a visible handshape and independently interpolate reviewed palm turns."""
    frames = clip["frames"]
    side = review["side"]
    first, last = review["frames"]
    pose_frames = review["shape_frames"]
    keys, samples = zip(*review["palm_keys"])
    used = [*pose_frames, *samples]
    if (clip["format"] != "landmarks-v1" or clip["fps"] != FPS
            or side not in ("left", "right") or not pose_frames
            or not 0 <= first <= last < len(frames)
            or len(keys) < 2 or keys[0] > first or keys[-1] < last
            or any(a >= b for a, b in zip(keys, keys[1:]))
            or any(not 0 <= i < len(frames) or frames[i][side] is None for i in used)):
        raise ValueError("Invalid reviewed hand interval or missing reference hand landmarks.")

    shape = np.median([hand_frame(np.asarray(frames[i][side]))[1] for i in pose_frames], axis=0)
    palms = Rotation.concatenate([hand_frame(np.asarray(frames[i][side]))[0] for i in samples])
    interpolate = Slerp(keys, palms)
    wrist_index = 4 if side == "left" else 5
    for index in range(first, last + 1):
        frame = frames[index]
        frame[side] = (interpolate(index).apply(shape) + frame["pose"][wrist_index]).round(6).tolist()
    return clip


def convert_observations(observations, gloss, source, conservative=True, faces=None, source_frames=None):
    widths = [np.linalg.norm(body[0, :2] - body[1, :2]) for body, _ in observations]
    scale = .37 / np.median(widths)
    motion = [{"pose": ((body - body[:2].mean(axis=0)) * [scale, -scale, -scale]).round(6).tolist(),
               "left": None, "right": None} for body, _ in observations]
    left, left_review, left_used, left_shape, left_held = hand_track(observations, 0, motion, scale, conservative)
    right, right_review, right_used, right_shape, right_held = hand_track(observations, 1, motion, scale, conservative)
    clip = {"format": "landmarks-v1", "fps": FPS, "gloss": gloss, "source": source, "frames": motion}
    review = {"fps": FPS, "low_agreement": {"left": left_review, "right": right_review},
              "handshape_uncertain": {"left": left_shape, "right": right_shape},
              "held_shape": {"left": left_held, "right": right_held},
              "possible_contact": contacts_to_review(observations, left, right, tracked_only=conservative),
              "preset_frames": {"left": left_used, "right": right_used}}
    if conservative:
        review["reconstructed_no_observation"] = {
            side: spans(i for i, (choice, frame) in enumerate(zip(chosen, motion))
                        if choice is None and frame[side] is not None)
            for side, chosen in (("left", left), ("right", right))
        }
        review["missing_observation"] = {
            side: spans(i for i, choice in enumerate(chosen) if choice is None)
            for side, chosen in (("left", left), ("right", right))
        }
        if faces is not None:
            from bim_image_fit import image_fit

            faces = list(faces)
            face_candidates, unknown_face = face_proximity_to_review(faces, left, right)
            baseline = deepcopy(motion)
            evidence = image_fit(motion, observations, [left, right], faces)
            review["four_fingers_folded"] = {
                side: spans(i for i, item in enumerate(evidence) if side in item.get("four_fingers_folded", {}))
                for side in ("left", "right")
            }
            from bim_visual_audit import add_visual_audit
            add_visual_audit(evidence, observations, [left, right], faces, FPS)
            if source_frames is not None:
                from bim_paired_motion import apply_paired_motion, conversion_rows, scan_turn_rows
                source_rows = list(conversion_rows(observations, (left, right)))
                clip, review["paired_motion"] = apply_paired_motion(
                    clip, source_rows, source_frames.__getitem__, turn_rows=scan_turn_rows(source_frames))
            regions = {}
            for item in face_candidates:
                start, end = item["frames"]
                regions.setdefault((item["hand"], item["region"]), set()).update(range(start, end + 1))
            for i, item in enumerate(evidence):
                for side, (region, *_rest) in item.get("eyes", {}).items():
                    regions.setdefault((side, region), set()).add(i)
            review["possible_face_proximity_2d"] = sorted(
                ({"hand": side, "region": region, "frames": run}
                 for (side, region), frames in regions.items() for run in spans(frames)),
                key=lambda entry: (entry["frames"], entry["hand"], entry["region"]))
            review["face_untracked"] = unknown_face
            result = subprocess.run(
                ["node", str(Path(__file__).with_name("bim-projection-report.mjs"))],
                input=json.dumps({"clip": clip, "baseline": baseline, "evidence": evidence}, allow_nan=False),
                capture_output=True, text=True, check=True,
            )
            review["avatar_projection_error"] = json.loads(result.stdout)
        review["contact_evidence"] = "source_2d_only"
        review["frame_ranges"] = "zero_based_inclusive; seconds = frame / fps"
    return clip, review


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--gloss")
    parser.add_argument("--source")
    parser.add_argument("--require-source-review", action="store_true",
                        help="Stop before writing if this recording has no matching performance review.")
    parser.add_argument("--review-spec", type=Path, help="Apply hand keyframes to an existing landmarks JSON.")
    args = parser.parse_args()
    if args.review_spec:
        if args.require_source_review:
            parser.error("--require-source-review requires the source video or frames.")
        clip = json.loads(args.input.read_text(encoding="utf-8"))
        review = json.loads(args.review_spec.read_text(encoding="utf-8"))
        apply_reviewed_hand_span(clip, review)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(clip, separators=(",", ":")) + "\n", encoding="utf-8")
        return
    if not args.gloss or not args.source:
        parser.error("--gloss and --source are required for video conversion.")
    frames = video_frames(args.input)
    if not 2 <= len(frames) <= 301 or any(frame is None for frame in frames):
        parser.error("Provide 2–301 readable video frames at the 20 fps output rate.")
    from performance_review import find_review, apply_performance_review
    from bim_review_checklist import build_checklist
    spec = find_review(args.source, args.gloss, frames)
    if args.require_source_review and spec is None:
        parser.error("No matching source review. Run without this flag only to make a review preview.")
    # A matched reviewed recipe keeps the exact tracking baseline its keyframes were checked against.
    recovered = [[], []] if spec is None else None
    observations = detect(frames, metric_depth=spec is not None, recovered=recovered)
    faces = facial_observations(frames) if spec is None else None
    clip, review = convert_observations(observations, args.gloss, args.source, conservative=spec is None, faces=faces,
                                        source_frames=frames)
    if recovered is not None:
        review["recovered_by_wrist_crop"] = {side: spans(indices)
                                             for side, indices in zip(("left", "right"), recovered)}
    if spec is not None:
        apply_performance_review(clip, frames, spec)
    review["untracked"] = {side: spans(i for i, f in enumerate(clip["frames"]) if f[side] is None)
                           for side in ("left", "right")}
    review["status"] = "source_review_applied" if spec else "unreviewed_preview"
    clip["reviewStatus"] = review["status"]
    if spec is not None:
        # Validate the actual rig before replacing any existing reviewed output.
        with NamedTemporaryFile("w", suffix=".json", encoding="utf-8", delete=False) as candidate:
            candidate_path = Path(candidate.name)
        try:
            candidate_path.write_text(json.dumps(clip, allow_nan=False), encoding="utf-8")
            check = Path(__file__).resolve().with_name(spec["rig_check"])
            subprocess.run(["node", str(check), str(candidate_path)], check=True)
        finally:
            candidate_path.unlink(missing_ok=True)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    review["rule_checklist"] = build_checklist(review, len(frames))
    for path, content in ((args.output.with_suffix(".review.json"), review), (args.output, clip)):
        serialized = json.dumps(content, allow_nan=False, separators=(",", ":")) + "\n"
        with NamedTemporaryFile("w", encoding="utf-8", delete=False, dir=path.parent) as pending:
            pending.write(serialized)
        Path(pending.name).replace(path)
    print(f"{args.output}: {review['status']} ({len(frames)} frames)")


if __name__ == "__main__":
    main()
