"""Rerun only rejected MFD clips using local rules and a severity review."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from bim_local_repair import bridge_one_frame, contact_spans, face_spans, route_spans

tiers = importlib.import_module("pilot-mfd-tiers")
ROOT = tiers.ROOT
read, write, sha, run = tiers.read, tiers.write, tiers.sha, tiers.run

ROLE_REVIEW = """对每个词独立看完带帧号的原片（左）和最终角色回放（右）。只用图片和本提示，不调用工具。
material：在主动作里有清楚可见且影响保真的错手形、错掌向、错落点、应靠拢却明显分开、
应释放却没释放、明显路线或顺序差异，或明显失真。一个帧发生在关键动作且有连续证据也可以重大。
minor：差异只在已经完成主动作的收势，或到同个可见位置只差1至2帧且动作顺序未变。
uncertain：关键手形、落点、接触或同期有明显变化的嘴形和头部无法确认。二维重叠本身不能证明接触。
none：可见主动作一致，无明显差异。忽略角色长相及原片画面外的待机手。
若发现多个级别，按最严重的输出。minor 只用于可以明确定位的非关键差异。用中文简要给出时间与实际所见。
返回一个 reviews 数组，每条用图片里相同的 id。"""


def hardlink(source, target):
    target.parent.mkdir(parents=True,exist_ok=True)
    if not target.exists():
        os.link(source,target)


def setup(before, batch, requested):
    old = read(before/"ai-review.json")
    lock = read(before/"sample-lock.json")
    samples = [row for row in lock["selected_without_viewing"] if old[row["id"]]["decision"]=="hold"]
    if requested:
        available={row["id"]:row for row in samples}
        if not set(requested) <= available.keys() or len(set(requested))!=len(requested):
            raise ValueError("Requested IDs must be distinct previously rejected clips")
        samples=[available[slug] for slug in requested]
    picked = {row["id"] for row in samples}
    batch.mkdir(parents=True,exist_ok=True)
    write(batch/"sample-lock.json",{**lock,"selected_without_viewing":samples})
    frozen = read(before/"automatic/SHA256.json")
    frozen["recordings"] = [row for row in frozen["recordings"] if row["id"] in picked]
    for slug in sorted(picked):
        for filename in (slug+".json",slug+".review.json"):
            hardlink(before/"automatic"/filename,batch/"automatic"/filename)
        for frame in (before/".work/source"/slug).iterdir():
            if frame.is_file():
                hardlink(frame,batch/".work/source"/slug/frame.name)
    write(batch/"automatic/SHA256.json",frozen)
    return samples,old


def frames_from_finding(text, total):
    numbers = [round(float(n)*20) for n in re.findall(r"(?<!\d)(\d+\.\d+)\s*(?=[–—\-～至秒s])",text)]
    numbers.extend(int(n) for n in re.findall(r"(?:#|第)\s*(\d+)",text))
    valid = sorted(n for n in numbers if 0<=n<total)
    return ((max(0,valid[0]-3),min(total-1,valid[-1]+3)) if valid else (0,total-1))


def relevant(finding, edits, total):
    start,end = frames_from_finding(finding,total)
    contact = bool(re.search(r"触碰|接触|相接|相贴|靠拢|分开|间隔|间隙|交叠|交叉|重叠|紧握|合拢|两手位置|双手相距|双手间距",finding))
    face = bool(re.search(r"眼侧|眼下|太阳穴|耳侧|眼前|嘴唇|口鼻|嘴鼻|眼部|额头|下巴|脸颊|颈侧|脸侧|脸部|脸旁|头顶|嘴边|嘴前|脸前|脸下方",finding))
    for edit in edits:
        index = edit.get("frame",edit.get("frames",[-1])[0])
        if start<=index<=end and (edit["rule"]=="gap" or edit["rule"]=="contact" and contact or edit["rule"]=="face" and face):
            return True
    return False


def borderline(finding,total):
    a,b = frames_from_finding(finding,total)
    if re.search(r"表情|皱眉|鼓脸|张嘴|抬头|倾斜|低头",finding):
        if not re.search(r"手掌|手指|双手|单手|前臂|手肘|手在|手停|手掠|手位",finding):
            return True
    return b-a<=9 and bool(re.search(r"突然|收回|放下|时间|落下|已弯曲|仍在胸前|已到",finding))


def local_pass(pilot, before, sample, old):
    slug=sample["id"]
    base=before/"candidates"/(slug+".json")
    if sha(base)!=old["motion_sha256"]:
        raise ValueError("Old motion changed for "+slug)
    report_path=pilot.work/f"{slug}-local.json"
    candidate=pilot.clip(slug)
    rule_sha=hashlib.sha256(b"".join((ROOT/"scripts"/name).read_bytes()
        for name in ("bim_local_repair.py","bim-local-fit.mjs","redo-mfd-local.py"))).hexdigest()
    if report_path.exists() and candidate.exists():
        previous=read(report_path)
        if previous.get("rules_sha256")==rule_sha and previous["after_sha256"]==sha(candidate):
            return previous
    source=read(pilot.batch/"automatic"/(slug+".json"))
    report=read(pilot.batch/"automatic"/(slug+".review.json"))
    clip=read(base)
    edits=bridge_one_frame(clip,source)
    raw=pilot.work/f"{slug}-gap.json"
    write(raw,clip)
    folder=pilot.work/"source"/slug
    proposals=contact_spans(source,report,folder)
    proposals.extend(face_spans(source,report,folder))
    proposals.extend(route_spans(source,report,proposals,edits))
    accepted=pilot.work/f"{slug}-fit-results.json"
    if proposals:
        guide=pilot.work/f"{slug}-local-proposals.json"
        write(guide,proposals)
        run("node",ROOT/"scripts/bim-local-fit.mjs",raw,guide,candidate,accepted)
        edits.extend(read(accepted))
    if not edits:
        shutil.copyfile(base,candidate)
    elif not proposals:
        shutil.copyfile(raw,candidate)
    data=dict(id=slug,before_sha256=sha(base),after_sha256=sha(candidate),edits=edits,
              rules_sha256=rule_sha,
              changed=bool(edits),send_to_ai=relevant(old["finding"],edits,sample["count"])
                     or borderline(old["finding"],sample["count"]))
    write(report_path,data)
    print("LOCAL",slug,len(edits),"review" if data["send_to_ai"] else "retained hold",flush=True)
    return data


def severity_audit(pilot, slugs, size=5):
    schema=pilot.work/"severity-schema.json"
    fields={"id":{"type":"string"},"severity":{"type":"string","enum":["none","minor","material","uncertain"]},
            "finding":{"type":"string"}}
    write(schema,{"type":"object","additionalProperties":False,"required":["reviews"],"properties":{"reviews":{
          "type":"array","items":{"type":"object","properties":fields,"required":list(fields),"additionalProperties":False}}}})
    groups=[slugs[i:i+size] for i in range(0,len(slugs),size)]
    def task(group):
        images=[sheet for slug in group for sheet in pilot.make_sheets(slug,"terra")]
        try:
            result=pilot.ask("terra","severity",group,images,ROLE_REVIEW+" IDs: "+", ".join(group),schema)
            return {row["id"]:row for row in result["reviews"]}
        except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
            print("SEVERITY AUDIT UNAVAILABLE",group,error,flush=True)
            return {}
    results={}
    with ThreadPoolExecutor(max_workers=3) as pool:
        for value in pool.map(task,groups):
            results.update(value)
    return results


def matched_baseline(before, slugs):
    """Attribute shared old calls proportionally by their returned clip IDs."""
    count=0
    allocated=0.
    matched_credits=0.
    for response in (before/".work/metered-calls").glob("*.response"):
        payload=read(response)
        ids={row["id"] for row in payload["reviews"]}
        overlap=len(ids&slugs)
        if not overlap:
            continue
        model=response.name.split("-",1)[0]
        raw,cache,output=tiers.RATES[model]
        for line in response.with_suffix(".jsonl").read_text(encoding="utf8").splitlines():
            if not line.startswith("{"):
                continue
            event=json.loads(line)
            if event.get("type")!="turn.completed":
                continue
            usage=event["usage"]
            cached=usage.get("cached_input_tokens",0)
            estimate=((usage["input_tokens"]-cached)*raw+cached*cache+usage["output_tokens"]*output)/1e6
            count+=1
            matched_credits+=estimate
            allocated+=estimate*overlap/len(ids)
    return dict(calls_touching_cohort=count,credits_touching_cohort=round(matched_credits,4),
                allocated_credits=round(allocated,4))


def execute(before, batch, requested):
    samples,old=setup(before,batch,requested)
    pilot=tiers.Pilot(batch,expected_count=len(samples))
    with ThreadPoolExecutor(max_workers=4) as pool:
        local=list(pool.map(lambda sample:local_pass(pilot,before,sample,old[sample["id"]]),samples))
    write(batch/"local-repairs.json",local)
    selected=[item["id"] for item in local if requested or item["send_to_ai"]]
    ids=[s["id"] for s in samples]
    changed={item["id"] for item in local if item["changed"]}
    capture={}
    for slug in ids:
        if slug in changed:
            continue
        prior=before/".work/avatar"/slug
        destination=pilot.work/"avatar"/slug
        for file in prior.iterdir():
            hardlink(file,destination/file.name)
    pilot.render(ids)
    results=severity_audit(pilot,selected,size=2 if requested else 5)
    write(batch/"severity.json",results)
    final={}
    for slug in ids:
        capture[slug]=pilot.capture(slug)
        clip=pilot.clip(slug)
        assert capture[slug]["sha256"]==sha(clip)
        assert capture[slug]["source_sha256"]==old[slug]["source_sha256"]
        decision=results.get(slug)
        accept=decision is not None and decision["severity"] in ("none","minor")
        if slug in changed:
            video=pilot.movie(slug)
        else:
            video=pilot.dest/(slug+"-comparison.mp4")
            hardlink(before/"candidates"/video.name,video)
        finding=(decision["finding"] if decision else
                 "候选已送审但未取得终审结果。" if slug in selected else
                 "沿用原判定，本轮修正未覆盖已知问题。"+old[slug]["finding"])
        final[slug]=dict(decision="accept" if accept else "hold",finding=finding,
            severity=decision["severity"] if decision else "retained_hold",
            reviewer="AI severity review" if decision else "prior visual hold",
            reviewed_frames=list(range(capture[slug]["frames"])) if decision else [],
            unresolved=[] if accept else [finding],motion_sha256=sha(clip),
            source_sha256=capture[slug]["source_sha256"],video_sha256=sha(video))
    write(pilot.work/"capture.json",list(capture.values()))
    write(pilot.dest/"SHA256.json",{"recordings":list(pilot.sources.values()),
          "files":{pilot.clip(slug).relative_to(ROOT).as_posix():sha(pilot.clip(slug)) for slug in ids}})
    write(batch/"ai-review.json",final)
    admitted=tiers.admission.admit(batch,ROOT/"models/bim-library/mfd")
    baseline=matched_baseline(before,set(ids))
    usage=pilot.meter()
    calls=sum(m["metered_turns"] for m in usage["by_tier"].values())
    equivalent=sum(m["standard_credit_equivalent"] for m in usage["by_tier"].values())
    write(batch/"metrics.json",dict(total=len(ids),changed=len(changed),new_admissions=admitted,
        edited_clips_by_rule=Counter(rule for item in local for rule in {e["rule"] for e in item["edits"]}),
        selected_for_review=selected,reviewed=len(results),severity=Counter(row["severity"] for row in final.values()),
        baseline=baseline,new_calls=calls,estimated_credits=round(equivalent,4),usage=usage,
        allocation_comparison=dict(calls_saved=baseline["calls_touching_cohort"]-calls,
                                   credit_equivalent_saved=round(baseline["allocated_credits"]-equivalent,4))))


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("before",type=Path)
    parser.add_argument("batch",type=Path)
    parser.add_argument("--only",nargs="+")
    args=parser.parse_args()
    with tiers.batch_review.preview_server():
        execute(args.before.resolve(),args.batch.resolve(),args.only)
