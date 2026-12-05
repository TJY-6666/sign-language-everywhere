"""Convert the locked MFD recordings through the ordinary video entry point."""
import argparse
import json
import hashlib
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

script = Path(__file__).resolve()


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def manifest(files, repo):
    return {str(path.relative_to(repo).as_posix()): digest(path) for path in files}


def write_new(path, obj):
    with path.open("x", encoding="utf-8") as handle:
        json.dump(obj, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def convert(sample, *, batch, dest, repo, recipe, log_dir, resume):
    slug = sample["id"]
    folder = batch / ".work/source" / slug
    metadata = read(folder / "source.json")
    if any(metadata[key] != sample[key] for key in ("id", "url", "fps", "count")):
        raise ValueError(f"{slug}: source metadata differs from the frozen recording")
    count = metadata["count"]
    inputs = [folder / f"frame{i:03}.jpg" for i in range(count)]
    assert sorted(folder.glob("frame*.jpg")) == inputs
    raw, source = hashlib.sha256(), hashlib.sha256()
    for frame in inputs:
        data = frame.read_bytes()
        raw.update(data)
        source.update(hashlib.sha256(data).digest())
    if raw.hexdigest() != metadata["frame_sequence_sha256"]:
        raise ValueError(f"{slug}: original frames differ from the frozen recording")
    motion = dest / (slug + ".json")
    report = dest / (slug + ".review.json")
    log_path = log_dir / (slug + "-conversion.log")
    finished = f"{motion}: unreviewed_preview ({count} frames)"

    def verify():
        clip, review = read(motion), read(report)
        if (clip["fps"] != metadata["fps"] or review["fps"] != clip["fps"]
                or len(clip["frames"]) != count or review["status"] != "unreviewed_preview"
                or clip["reviewStatus"] != review["status"]
                or clip["gloss"] != sample["english"] or clip["source"] != metadata["url"]
                or review["rule_checklist"]["frame_count"] != count):
            raise ValueError(f"{slug}: invalid conversion outputs")

    complete = False
    if resume and motion.is_file() and report.is_file() and log_path.is_file():
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
        if lines and lines[-1] == finished:
            try:
                verify()
                complete = True
            except (KeyError, ValueError):
                pass
    if not complete:
        args = [sys.executable, str(recipe / "scripts/bim-video-to-landmarks.py"), str(folder),
                str(motion), "--gloss", sample["english"], "--source", metadata["url"]]
        with log_path.open("w", encoding="utf-8") as log:
            subprocess.run(args, cwd=repo, stdout=log, stderr=log, check=True)
        verify()
    print(f"{slug}: {count} frames" + (" (resumed)" if complete else ""), flush=True)
    return {"id": slug, "frames": count, "source_frame_sequence_sha256": source.hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch", type=Path, default=script.parent.parent)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--ids", nargs="+", help="Process only these IDs within the frozen cohort.")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=2)
    parser.add_argument("--resume", action="store_true",
                        help="Keep completed previews from the same unchanged conversion pipeline.")
    parser.add_argument("--local-audit", action="store_true",
                        help="Re-track the originals and run local repair and replay checks after conversion.")
    parser.add_argument("--conversion-bundle", type=Path,
                        help="Use a frozen copy of the conversion code while updating the audit rules.")
    args = parser.parse_args()
    batch = args.batch.resolve()
    repo = script.parents[2] if script.parent.name == "mfd-batch" else batch.parents[1]
    recipe = args.conversion_bundle.resolve() if args.conversion_bundle else repo
    dest = (args.output or batch / "automatic").resolve()
    if not dest.is_relative_to(repo):
        parser.error("Output must be inside the project.")
    samples = read(batch / "sample-lock.json")["selected_without_viewing"]
    ids = [sample["id"] for sample in samples]
    if len(set(ids)) != len(ids) or any(not re.fullmatch(r'[a-z0-9-]+', key) for key in ids):
        parser.error("The lock must have unique recording IDs.")
    if args.ids:
        if set(args.ids) - set(ids):
            parser.error("All requested IDs must be present in the sample lock.")
        samples = [sample for sample in samples if sample["id"] in args.ids]
    code = [recipe / item for item in (
        "scripts/bim-video-to-landmarks.py", "scripts/bim_image_fit.py", "scripts/bim_review_checklist.py",
        "scripts/bim-projection-report.mjs", "scripts/bim-preview-rig.mjs", "scripts/bim_visual_audit.py", "scripts/reviewed_hand.py",
        "scripts/bim_paired_motion.py", "scripts/bim-fit-paired-hands.mjs", "scripts/bim-fit-paired-turn.mjs",
        "scripts/bim_hand_interactions.py", "scripts/bim_source_contacts.py", "scripts/bim-fit-hand-interactions.mjs",
        "scripts/bim_motion_followup.py", "scripts/bim_head_motion.py", "scripts/bim_raised_hand.py",
        "scripts/bim-fit-visible-digits.mjs", "scripts/bim-fit-face-targets.mjs", "scripts/bim-fit-observed-motion.mjs",
        "scripts/bim-fit-tracking.mjs", "scripts/bim-fit-clearance.mjs", "scripts/bim-fit-transition-jumps.mjs",
        "scripts/check-bim-paired-turn.mjs", "scripts/check-bim-physics.mjs", "scripts/bim-pose-physics.mjs",
        "scripts/performance_review.py", "extension/avatar/image-fit.js", "extension/avatar/hands.js",
        "extension/avatar/landmarks.js", "extension/avatar/renderer.js",
        "extension/avatar/assets/left.glb", "extension/avatar/assets/right.glb")]
    if not args.conversion_bundle:
        code.append(recipe / "scripts/bim-bake-soft-transitions.mjs")
    before = manifest(code, recipe)
    dest.mkdir(parents=True, exist_ok=True)
    legacy = args.output is None and script.parent.name == ".work"
    stamp=(batch if legacy else dest) / "PIPELINE-SHA256.json"
    if stamp.exists():
        if read(stamp)!=before:raise RuntimeError("Conversion tools changed; create a fresh batch")
    else:write_new(stamp,before)
    log_dir = batch / ".work" if legacy else dest / "logs"
    log_dir.mkdir(exist_ok=True)
    result_path = dest / "SHA256.json"
    if result_path.exists() and not args.resume:
        parser.error("This output already has a completed conversion. Use --resume or another directory.")
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        recordings = list(pool.map(lambda sample: convert(sample, batch=batch, dest=dest, repo=repo,
                                                          recipe=recipe, log_dir=log_dir, resume=args.resume), samples))
    if manifest(code, recipe) != before:
        raise RuntimeError("Conversion or playback code changed during the run.")
    artifacts = [dest / (s["id"] + suffix) for s in samples for suffix in (".json", ".review.json")]
    result = {"recordings": recordings, "files": manifest(artifacts, repo)}
    if result_path.exists():
        if read(result_path) != result:
            raise RuntimeError("The output no longer matches its completed conversion manifest.")
    else:
        write_new(result_path, result)
    if args.local_audit:
        audit = dest / "local-verification"
        command = [
            sys.executable, "-X", "utf8", str(repo / "scripts/check-mfd-local-batch.py"),
            str(batch), str(dest), str(audit / "audit.json"),
            "--face-repairs", str(audit / "candidates"), "--workers", "1",
            "--retry-depth",
            "--ids", *(sample["id"] for sample in samples),
        ]
        if args.resume:
            command.append("--resume")
        subprocess.run(command, cwd=repo, check=True)


if __name__ == "__main__":
    main()

