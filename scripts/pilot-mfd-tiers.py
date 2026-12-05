"""Evaluate two independent visual passes, repair escalations, and admit verified motion."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from PIL import Image, ImageDraw, ImageOps
import imageio_ffmpeg

batch_review = importlib.import_module("review-mfd-batch")
admission = importlib.import_module("admit-bim-motion")
ROOT = batch_review.ROOT
MODELS = {"luna": "gpt-6-luna", "terra": "gpt-6.1-terra", "sol": "gpt-6.1-sol"}
EFFORT = {"luna": "low", "terra": "medium", "sol": "high"}
RATES = {"luna": (2.5, .25, 12.5), "terra": (25, 1.25, 125), "sol": (50, 2.5, 250)}
read, write, sha, run = batch_review.read, batch_review.write, batch_review.sha, batch_review.run


def audit_schema():
    properties = {
        "id": {"type": "string"},
        "verdict": {"type": "string", "enum": ["pass", "defect", "uncertain"]},
        "complexity": {"type": "string", "enum": ["simple", "complex", "uncertain"]},
        "finding": {"type": "string"},
    }
    item = {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}
    return {"type": "object", "properties": {"reviews": {"type": "array", "items": item}},
            "required": ["reviews"], "additionalProperties": False}


class Pilot:
    def __init__(self, batch, *, rolling=False, expected_count=100):
        self.batch = batch.resolve()
        self.work = self.batch / ".work"
        self.dest = self.batch / "candidates"
        self.dest.mkdir(exist_ok=True)
        self.sheets = self.work / "audit-sheets"
        self.sheets.mkdir(exist_ok=True)
        self.calls = self.work / "metered-calls"
        self.calls.mkdir(exist_ok=True)
        self.samples = read(self.batch / "sample-lock.json")["selected_without_viewing"]
        assert len(self.samples) == expected_count
        manifest = self.batch / "automatic/SHA256.json"
        self.frozen = read(manifest) if manifest.exists() else {"recordings": [], "files": {}}
        if not rolling and not manifest.exists():
            raise ValueError("Conversion manifest is missing")
        self.sources = {s["id"]: s for s in self.frozen["recordings"]}
        self.audit_schema_path = self.work / "audit-schema.json"
        self.guide_schema_path = self.work / "repair-schema.json"
        write(self.audit_schema_path, audit_schema())
        guide = batch_review.decision_schema()
        guide["properties"]["id"] = {"type": "string"}
        guide["required"].append("id")
        write(self.guide_schema_path, {"type":"object","additionalProperties":False,
              "required":["reviews"],"properties":{"reviews":{"type":"array","items":guide}}})

    def clip(self, slug):
        return self.dest / (slug + ".json")

    def capture(self, slug):
        return read(self.work / "avatar" / slug / "capture.json")

    def render(self, slugs):
        pending = []
        for slug in slugs:
            stamp = self.work / "avatar" / slug / "capture.json"
            if not stamp.exists() or read(stamp)["sha256"] != sha(self.clip(slug)):
                pending.append(slug)
        if pending:
            run("node", ROOT / "scripts/mfd-batch/fast-render.mjs", self.batch, *pending)

    def panel(self, slug, index, original, size):
        if original:
            file = self.work / "source" / slug / f"frame{index:03}.jpg"
        else:
            file = self.work / "avatar" / slug / f"{index:03}.jpg"
        with Image.open(file) as pic:
            if not original:
                pic = pic.crop((48, 30, 336, 384))
            return ImageOps.contain(pic.convert("RGB"), size, Image.Resampling.LANCZOS)

    def make_sheets(self, slug, tier, *, finding=None):
        capture = self.capture(slug)
        assert capture["sha256"] == sha(self.clip(slug))
        assert capture["source_sha256"] == self.sources[slug]["source_frame_sequence_sha256"]
        count = capture["frames"]
        if finding is not None:
            moments = [round(float(n)*20) for n in re.findall(r"(?<!\d)(\d+\.\d+)\s*(?=[–—\-～至秒s])",finding)]
            moments.extend(int(n) for n in re.findall(r"#(\d+)",finding))
            moments = sorted(n for n in moments if 0 <= n < count)
            evenly = {round(i*(count-1)/11) for i in range(12)}
            if moments:
                start, end = max(0,moments[0]-4), min(count-1,moments[-1]+4)
                evenly.update(round(start+i*(end-start)/15) for i in range(16))
            indices=sorted(evenly)
            tier += "-repair-" + hashlib.sha256(str(indices).encode()).hexdigest()[:8]
        elif tier == "luna":
            indices = sorted({round(i * (count-1)/11) for i in range(12)})
        else:
            indices = list(range(count))
        output = []
        for start in range(0, len(indices), 16):
            filename = self.sheets / f"{slug}-{tier}-{capture['sha256'][:12]}-{start:03}.jpg"
            output.append(filename)
            if filename.exists():
                continue
            selected = indices[start:start+16]
            sheet = Image.new("RGB", (1440, 36 + ((len(selected)+3)//4)*154), "#161b20")
            draw = ImageDraw.Draw(sheet)
            draw.text((12, 8), f"{slug} | source on left of each pair / avatar on right | 20 fps", fill="white")
            for j, index in enumerate(selected):
                x, y = j % 4 * 360, j // 4 * 154 + 35
                draw.text((x+5, y), f"#{index} / {index/20:.2f}s", fill="white")
                for k in range(2):
                    shot = self.panel(slug, index, k == 0, (176, 137))
                    sheet.paste(shot, (x + k*180 + (180-shot.width)//2, y+14))
            sheet.save(filename, quality=87)
        return output

    def ask(self, tier, stage, slugs, images, prompt, schema):
        key = hashlib.sha256((prompt + "\n" + "\n".join(p.name for p in images)).encode()).hexdigest()[:16]
        stem = self.calls / f"{tier}-{stage}-{key}"
        result_path = stem.with_suffix(".json")
        if result_path.exists():
            return read(result_path)
        command = [shutil.which("codex.cmd") or "codex", "exec", "--json", "--ephemeral",
                   "--skip-git-repo-check", "--sandbox", "read-only", "-m", MODELS[tier],
                   "-c", f'model_reasoning_effort="{EFFORT[tier]}"',
                   "--output-schema", str(schema), "-o", str(stem.with_suffix(".response"))]
        for image in images:
            command.extend(("-i", str(image)))
        with stem.with_suffix(".stderr").open("w", encoding="utf8") as error_log, \
             stem.with_suffix(".jsonl").open("w", encoding="utf8") as event_log:
            completed = subprocess.run(command+["-"], input=prompt, text=True, encoding="utf8",
                                       stdout=event_log, stderr=error_log, cwd=ROOT, timeout=425)
        if completed.returncode:
            error_text = stem.with_suffix(".stderr").read_text(encoding="utf8", errors="replace")
            raise RuntimeError(f"{tier} {stage} {slugs}: {error_text.splitlines()[-1:]}")
        result = read(stem.with_suffix(".response"))
        if "reviews" in result and (len(result["reviews"]) != len(slugs) or {r["id"] for r in result["reviews"]} != set(slugs)):
            raise ValueError("Missing or duplicate model decisions")
        write(result_path, result)
        return result

    def audit(self, tier, slugs, stage):
        size = 6 if tier == "luna" else 3
        groups = [slugs[i:i+size] for i in range(0, len(slugs), size)]
        instructions = (
            "Review each sign independently. Use ONLY the attached pictures and return only the schema JSON. "
            "Do not use tools or delegate. Per numbered pair the original is left, avatar right. "
            "A defect is a visible material mismatch in handedness, fingers, palm direction, location, "
            "depth/contact, trajectory, size, timing or meaningful head/face movements. "
            "An uncertain verdict means insufficient visual evidence, not a visible defect. "
            "Pass when no material difference is visible given the evidence. Ignore the avatar's appearance "
            "and idle hand pose outside the source camera. Mark complexity from SOURCE alone: complex if it involves "
            "hand contact, occlusion, fine finger changes, a face target or expressive head movement; otherwise simple. "
            "Write findings in Chinese with the observed frame or time, at most 70 characters."
        )
        if tier == "luna":
            instructions += " This is a screen on 12 sampled pairs."
        else:
            instructions += " Numbered pairs cover every frame. Check the whole clip including boundaries."

        def task(group):
            images = [p for slug in group for p in self.make_sheets(slug, tier)]
            return self.ask(tier, stage, group, images, instructions+" IDs: "+", ".join(group), self.audit_schema_path)

        decisions = {}
        with ThreadPoolExecutor(max_workers=3) as pool:
            for group, future in zip(groups, [pool.submit(task, group) for group in groups]):
                try:
                    decisions.update((row["id"], row) for row in future.result()["reviews"])
                except (ValueError, RuntimeError, OSError, subprocess.TimeoutExpired) as error:
                    print("AUDIT ERROR", tier, group, error, flush=True)
        write(self.batch / f"{stage}-{tier}.json", decisions)
        return decisions

    def repair(self, tier, rows):
        def apply_one(slug, result):
            try:
                if result["decision"] != "repair":
                    return
                guide = {k:v for k,v in (result["guide"] or {}).items() if v}
                if not any(k != "armScale" for k in guide):
                    return
                clip = self.clip(slug)
                count = self.capture(slug)["frames"]
                guide.setdefault("armScale", read(clip).get("armScale", [1,1]))
                guide.update(localized=True, input_sha256=sha(clip))
                batch_review.validate_guide(guide, count)
                guide_file = self.work / f"{slug}-{tier}-guide.json"
                corrected = self.work / f"{slug}-{tier}-corrected.json"
                write(guide_file, guide)
                run(sys.executable, ROOT / "scripts/fit-bim-reviewed-arms.py", clip, guide_file, corrected)
                batch_review.apply_hand_samples(corrected, guide)
                run("node", ROOT / "scripts/bim-bake-review-targets.mjs", corrected, guide_file)
                corrected.replace(clip)
                return slug
            except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
                print("REPAIR ERROR", slug, error, flush=True)

        def request_group(group):
            prompt = (ROOT / "scripts/mfd-batch/review-prompt.txt").read_text(encoding="utf8")
            prompt += "\nReturn one object with a reviews array and one independent decision per exact clip ID. "
            prompt += "Attempt the following independently observed issues if fixable.\n"
            prompt += json.dumps({slug:rows[slug] for slug in group}, ensure_ascii=False)
            try:
                images=[image for slug in group for image in self.make_sheets(slug,tier,finding=rows[slug])]
                result = self.ask(tier,"repair",group,images,
                                  prompt,self.guide_schema_path)
                return [slug for item in result["reviews"] if (slug:=apply_one(item["id"],item))]
            except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
                print("REPAIR REQUEST ERROR", tier, group, error, flush=True)
                return []

        slugs = list(rows)
        size = 3 if tier == "terra" else 2
        groups = [slugs[i:i+size] for i in range(0,len(slugs),size)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            changed = [slug for group in pool.map(request_group,groups) for slug in group]
        if changed:
            self.render(changed)
        return changed

    def meter(self):
        totals = {}
        failures = 0
        for log in self.calls.glob("*.jsonl"):
            tier = log.name.split("-",1)[0]
            usage = []
            for line in log.read_text(encoding="utf8", errors="replace").splitlines():
                if line.startswith("{"):
                    event = json.loads(line)
                    if event.get("type") == "turn.completed":
                        usage.append(event["usage"])
            if not usage:
                failures += 1
                continue
            item = totals.setdefault(tier, Counter())
            for entry in usage:
                item.update({k:entry.get(k,0) for k in ("input_tokens","cached_input_tokens","output_tokens")})
                item["metered_turns"] += 1
        for tier, usage in totals.items():
            raw, cache, output = RATES[tier]
            usage["standard_credit_equivalent"] = round(((usage["input_tokens"]-usage["cached_input_tokens"])*raw
                + usage["cached_input_tokens"]*cache + usage["output_tokens"]*output)/1e6, 4)
        return {"by_tier":totals, "calls_without_usage_event":failures}

    def movie(self, slug):
        target = self.dest / (slug+"-comparison.mp4")
        pending = target.with_name("."+target.name)
        command = [imageio_ffmpeg.get_ffmpeg_exe(), "-v","error","-y","-f","rawvideo","-pix_fmt","rgb24",
                   "-video_size","800x380","-framerate","20","-i","pipe:0","-an","-c:v","libx264",
                   "-threads","1","-preset","veryfast","-pix_fmt","yuv420p",str(pending)]
        with subprocess.Popen(command,stdin=subprocess.PIPE) as process:
            for i in range(self.capture(slug)["frames"]):
                frame = Image.new("RGB",(800,380),"#171b20")
                d = ImageDraw.Draw(frame)
                d.text((10,9),f"{slug}  |  SOURCE  {i/20:.2f}s",fill="white")
                d.text((410,9),"AVATAR",fill="white")
                for k in range(2):
                    side = self.panel(slug,i,k==0,(393,352))
                    frame.paste(side,(k*400+(400-side.width)//2,27+(352-side.height)//2))
                process.stdin.write(frame.tobytes())
            process.stdin.close()
            if process.wait():
                raise RuntimeError("Video encoding failed")
        pending.replace(target)
        return target

    def execute(self):
        ids = [s["id"] for s in self.samples]
        for slug in ids:
            source=self.batch/"automatic"/(slug+".json")
            assert self.frozen["files"][source.relative_to(ROOT).as_posix()] == sha(source)
            if not self.clip(slug).exists() or sha(self.clip(slug)) != sha(source):
                shutil.copyfile(source,self.clip(slug))
        self.render(ids)
        luna = self.audit("luna",ids,"initial")
        terra = self.audit("terra",ids,"independent")
        overlap = set(luna)&set(terra)
        false_passes = [slug for slug in ids if slug in overlap and luna[slug]["verdict"]=="pass"
                        and terra[slug]["verdict"]=="defect"]
        escalated_terra = [slug for slug in ids if slug in overlap and
                           (luna[slug]["verdict"]!="pass" or terra[slug]["verdict"]!="pass")]
        local_complex = {}
        for slug in ids:
            diagnostic=read(self.batch/"automatic"/(slug+".review.json"))
            local_complex[slug]=bool(diagnostic.get("possible_contact") or diagnostic.get("possible_face_proximity_2d"))
        summary={"selected":len(ids),"paired_reviews":len(overlap),"luna_missed_against_terra":false_passes,
                 "luna_completed":len(luna),"terra_completed":len(terra),
                 "luna_flagged_for_terra":[slug for slug,row in luna.items() if row["verdict"]!="pass"],
                 "terra_reference_defects":sum(terra[slug]["verdict"]=="defect" for slug in overlap),
                 "terra_uncertain":sum(row["verdict"]=="uncertain" for row in terra.values()),
                 "difficulty_reference":Counter(row["complexity"] for row in terra.values()),
                 "local_contact_or_face_risk":sum(local_complex.values()),"terra_production_escalation":escalated_terra}
        write(self.batch/"metrics.json",{**summary,"usage":self.meter()})
        terra_fixed=self.repair("terra",{slug:terra[slug]["finding"] for slug in escalated_terra
                                      if terra[slug]["verdict"]=="defect"})
        final={**terra, **self.audit("terra",terra_fixed,"replay")}
        sol_eligible=[slug for slug in escalated_terra if slug in final and final[slug]["verdict"]!="pass"
                      and (final[slug]["complexity"]=="complex" or local_complex[slug])]
        # Preserve the pilot's expensive tier for a small, reproducible sample of escalations.
        sol_ids=sorted(sol_eligible,key=lambda slug:hashlib.sha256(("sol-budget-100:"+slug).encode()).digest())[:10]
        write(self.batch/"metrics.json",{**summary,"sol_eligible":sol_eligible,"sol_escalation":sol_ids,
                                        "terra_repaired":terra_fixed,"usage":self.meter()})
        sol_fixed=self.repair("sol",{slug:final[slug]["finding"] for slug in sol_ids})
        final.update(self.audit("terra",sol_fixed,"sol-replay"))
        unverified=(set(terra_fixed)-set(read(self.batch/"replay-terra.json"))) | \
                   (set(sol_fixed)-set(read(self.batch/"sol-replay-terra.json")))
        write(self.work/"capture.json",[self.capture(slug) for slug in ids])
        revised = {**self.frozen,"files":{self.clip(slug).relative_to(ROOT).as_posix():sha(self.clip(slug)) for slug in ids}}
        write(self.dest/"SHA256.json",revised)
        records={}
        for slug in ids:
            decision=final.get(slug,{})
            accepted=slug in overlap and slug not in unverified and decision.get("verdict")=="pass"
            finding=decision.get("finding","模型未返回可验证结果。")
            if slug in unverified:
                finding="改后回放未取得 AI 判定。"
            records[slug]=dict(decision="accept" if accepted else "hold",reviewer="Independent Terra visual audit",
                               finding=finding,unresolved=[] if accepted else [finding],
                               reviewed_frames=list(range(self.capture(slug)["frames"])) if slug in final and slug not in unverified else [],
                               source_sha256=self.sources[slug]["source_frame_sequence_sha256"],
                               motion_sha256=sha(self.clip(slug)),video_sha256=sha(self.movie(slug)))
        write(self.batch/"ai-review.json",records)
        accepted=admission.admit(self.batch,ROOT/"models/bim-library/mfd")
        write(self.batch/"metrics.json",{**summary,"sol_eligible":sol_eligible,"sol_escalation":sol_ids,"terra_repaired":terra_fixed,
              "sol_repaired":sol_fixed,"admitted":accepted,"usage":self.meter()})

    def preflight(self):
        """Review complete leading groups while the remaining sources are still converting."""
        ids = [s["id"] for s in self.samples]
        marker = self.work / "preflight-running"
        marker.touch()
        try:
            luna, terra = {}, {}
            for start in range(0, len(ids)-5, 6):
                group = ids[start:start+6]
                inputs = [self.batch/"automatic"/(slug+".json") for slug in group]
                while not all(path.exists() for path in inputs):
                    time.sleep(3)
                for slug, source in zip(group, inputs):
                    folder = self.work/"source"/slug
                    metadata = read(folder/"source.json")
                    source_sum = hashlib.sha256(b"".join(
                        hashlib.sha256((folder/f"frame{i:03}.jpg").read_bytes()).digest()
                        for i in range(metadata["count"]))).hexdigest()
                    self.sources[slug] = {"source_frame_sequence_sha256":source_sum}
                    if not self.clip(slug).exists():
                        shutil.copyfile(source,self.clip(slug))
                self.render(group)
                luna.update(self.audit("luna",group,"initial"))
                terra.update(self.audit("terra",group,"independent"))
                write(self.batch/"progress.json", {"luna":luna,"terra":terra,"usage":self.meter()})
                if (self.batch/"automatic/SHA256.json").exists():
                    return
        finally:
            marker.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("batch",type=Path)
    parser.add_argument("--preflight",action="store_true")
    args = parser.parse_args()
    if not args.preflight:
        while (args.batch/".work/preflight-running").exists():
            time.sleep(3)
    with batch_review.preview_server():
        pilot = Pilot(args.batch, rolling=args.preflight)
        if args.preflight:
            pilot.preflight()
        else:
            pilot.execute()
