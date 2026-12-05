"""Locally recheck previous MFD holds for visible fists, then render changed clips."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib
import os
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np

from bim_image_fit import apply_visible_fists, visible_fist


pilot_module = importlib.import_module("pilot-mfd-tiers")
read, write, sha = pilot_module.read, pilot_module.write, pilot_module.sha
cv2.setNumThreads(1)


def scan_clip(before, batch, samples, prior, frozen, detector):
    report = []
    for sample in samples:
        slug = sample["id"]
        source = before / ".work/source" / slug
        original = before / "candidates" / (slug + ".json")
        clip = read(original)
        count = sample["count"]
        if len(clip["frames"]) != count or clip["fps"] != sample["fps"] or sha(original) != prior[slug]["motion_sha256"]:
            raise ValueError("Stale previous replay: " + slug)
        seen = {side: [None] * count for side in ("left", "right")}
        source_hash = hashlib.sha256()
        for i in range(count):
            data = (source / f"frame{i:03}.jpg").read_bytes()
            source_hash.update(hashlib.sha256(data).digest())
            image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f"Unreadable source frame {slug} {i}")
            height, width = image.shape[:2]
            result = detector.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
            for hand, handedness in zip(result.multi_hand_landmarks or [], result.multi_handedness or []):
                label = handedness.classification[0]
                if label.score < .72:
                    continue
                # The published recordings use unmirrored camera frames.
                side = "right" if label.label == "Left" else "left"
                xy = [[point.x * width, point.y * height] for point in hand.landmark]
                if visible_fist(xy):
                    seen[side][i] = xy
        digest = source_hash.hexdigest()
        if digest != frozen[slug]["source_frame_sequence_sha256"] or digest != prior[slug]["source_sha256"]:
            raise ValueError("Source frame sequence changed: " + slug)
        edits, rejected = apply_visible_fists(clip["frames"], seen, clip.get("armScale"))
        record = {"id": slug, "frames_scanned": count, "source_sha256": digest,
                  "visible_fist_frames": {side: sum(xy is not None for xy in track) for side, track in seen.items()},
                  "before_sha256": sha(original), "edits": edits, "projection_rejections": rejected}
        if edits:
            dest = batch / ".work/source" / slug
            dest.mkdir(parents=True, exist_ok=True)
            for frame in source.iterdir():
                if frame.is_file() and not (dest / frame.name).exists():
                    os.link(frame, dest / frame.name)
            target = batch / "candidates" / (slug + ".json")
            write(target, clip)
            record["after_sha256"] = sha(target)
        report.append(record)
        print("SCANNED", slug, count, len(edits), flush=True)
    return report


def execute(before, batch, library, workers):
    if before == batch:
        raise ValueError("Pick a separate batch output folder.")
    lock = read(before / "sample-lock.json")
    prior = read(before / "ai-review.json")
    frozen = {item["id"]: item for item in read(before / "candidates/SHA256.json")["recordings"]}
    samples = [item for item in lock["selected_without_viewing"] if prior[item["id"]]["decision"] == "hold"
               and not (library / "entries" / (item["id"] + ".json")).exists()]
    (batch / ".work").mkdir(parents=True, exist_ok=True)
    write(batch / "sample-lock.json", {**lock, "selected_without_viewing": samples})
    pilot = pilot_module.Pilot(batch, rolling=True, expected_count=len(samples))

    def scan(chunk):
        with mp.solutions.hands.Hands(static_image_mode=True, model_complexity=0,
                                      max_num_hands=2, min_detection_confidence=.36) as detector:
            return scan_clip(before, batch, chunk, prior, frozen, detector)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        records = [item for chunk in pool.map(scan, [samples[i::workers] for i in range(workers)]) for item in chunk]
    changed = [item["id"] for item in records if item["edits"]]
    write(batch / "local-repairs.json", records)
    write(batch / "usage.json", {"scanned": len(records), "frames_scanned": sum(r["frames_scanned"] for r in records),
                                 "changed": changed, "additional_model_calls": 0, "additional_batch_credits": 0})
    if not changed:
        return
    with pilot_module.batch_review.preview_server():
        pilot.render(changed)
    captures = []
    files = {}
    for slug in changed:
        capture = pilot.capture(slug)
        assert capture["sha256"] == sha(pilot.clip(slug))
        assert capture["source_sha256"] == frozen[slug]["source_frame_sequence_sha256"]
        movie = pilot.movie(slug)
        for path in (pilot.clip(slug), movie):
            files[path.relative_to(batch).as_posix()] = sha(path)
        captures.append(capture)
    write(batch / ".work/capture.json", captures)
    write(batch / "candidates/SHA256.json", {"recordings": [frozen[slug] for slug in changed], "files": files})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("batch", type=Path)
    parser.add_argument("--library", type=Path, default=Path("models/bim-library/mfd"))
    parser.add_argument("--workers", type=int, default=4, choices=range(1, 9))
    args = parser.parse_args()
    execute(args.before.resolve(), args.batch.resolve(), args.library.resolve(), args.workers)
