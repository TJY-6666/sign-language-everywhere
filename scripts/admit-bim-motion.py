"""Copy only clips with a matching AI visual pass into the local MFD library."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(data)
    try:
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def admit(batch, library):
    samples = read(batch / "sample-lock.json")["selected_without_viewing"]
    captures = {c["id"]: c for c in read(batch / ".work/capture.json")}
    frozen = read(batch / "candidates/SHA256.json")
    sources = {r["id"]: r for r in frozen["recordings"]}
    reviews = read(batch / "ai-review.json")
    if {s["id"] for s in samples} != set(reviews):
        raise ValueError("Incomplete AI review batch")
    accepted = []
    for item in samples:
        slug = item["id"]
        if not re.fullmatch(r"[a-z0-9-]+", slug):
            raise ValueError("Invalid entry ID")
        review = reviews[slug]
        clip = (batch / "candidates" / (slug + ".json")).read_bytes()
        movie = batch / "candidates" / (slug + "-comparison.mp4")
        capture = captures[slug]
        motion = json.loads(clip)
        if not (review["motion_sha256"] == capture["sha256"] == digest(clip)
                and review["source_sha256"] == sources[slug]["source_frame_sequence_sha256"]
                and review["video_sha256"] == digest(movie.read_bytes())
                and item["count"] == len(motion["frames"]) == capture["frames"] == sources[slug]["frames"]
                and motion["fps"] == capture["fps"] == item["fps"]
                and review["decision"] in ("accept", "hold") and review["finding"].strip()):
            raise ValueError("Invalid or stale evidence for " + slug)
        if review["decision"] == "accept":
            if review["reviewed_frames"] != list(range(item["count"])) or review["unresolved"]:
                raise ValueError("Incomplete visual pass for " + slug)
            key = review["motion_sha256"]
            entry = dict(id=slug, malay=item["malay"], english=item["english"], source=item["url"],
                         clip="../clips/" + key + ".json", status="ai_visual_pass", review=review)
            accepted.append((slug, key, clip, entry))
    eligible = []
    paired_reviews = {}
    if accepted:
        from bim_paired_motion import check_paired_turn

        paths = [batch / 'candidates' / (item[0]+'.json') for item in accepted]
        checked = subprocess.run(['node', Path(__file__).with_name('check-bim-physics.mjs'), '--dense', *paths],
                                 capture_output=True, text=True, encoding='utf-8', check=True)
        reports = [json.loads(line) for line in checked.stdout.splitlines()]
        if len(reports) != len(paths) or any(Path(r['file']) != path for r, path in zip(reports, paths)):
            raise ValueError('Incomplete physics check')
        for item, path, report in zip(accepted, paths, reports):
            if digest(path.read_bytes()) != item[1]:
                raise ValueError('Candidate changed during physics check: '+item[0])
            if not report['passed']:
                print('Physics hold:', item[0], sorted({issue['issue'] for issue in report['checks']}))
                continue
            paired = check_paired_turn(json.loads(item[2]), batch / '.work/source' / item[0],
                                       item[3]['review']['source_sha256'])
            paired_reviews[item[0]] = dict(motion_sha256=item[1], **paired)
            if paired['findings']:
                print('Paired palm hold:', item[0], json.dumps(paired['findings']))
                continue
            item[3]['physics_review'] = {key: report[key] for key in ('passed','samples')}
            item[3]['paired_palm_review'] = paired
            eligible.append(item)
    atomic_write(batch / 'paired-palm-review.json', json.dumps(paired_reviews, indent=2).encode('utf-8'))
    for slug, key, clip, entry in eligible:
        atomic_write(library / "clips" / (key + ".json"), clip)
        atomic_write(library / "entries" / (slug + ".json"),
                     json.dumps(entry, ensure_ascii=False, indent=2).encode("utf-8"))
    print("Accepted:", [a[0] for a in eligible], "of", len(samples))
    return [item[0] for item in eligible]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("batch", type=Path)
    parser.add_argument("--library", type=Path, default=Path("models/bim-library/mfd"))
    args = parser.parse_args()
    admit(args.batch, args.library)
