"""Render locked MFD candidates, request read-only visual decisions, repair and admit."""
import argparse, hashlib, json, math, shutil, subprocess, sys, time
from contextlib import contextmanager
from urllib.request import urlopen
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
def read(p): return json.loads(p.read_text(encoding='utf-8-sig'))
def write(p,x): p.write_text(json.dumps(x,ensure_ascii=False,indent=2),encoding='utf8')
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def run(*args): subprocess.run(args,cwd=ROOT,check=True)
@contextmanager
def preview_server():
    def ready():
        try:
            with urlopen('http://127.0.0.1:4320/',timeout=2) as response:
                return b'id="avatar"' in response.read()
        except OSError:return False
    if ready():
        yield
        return
    child=subprocess.Popen(['node','output/bim-first-step/serve.mjs'],cwd=ROOT)
    try:
        for _ in range(40):
            if ready():break
            if child.poll() is not None:raise RuntimeError('Preview server exited')
            time.sleep(.25)
        else:raise RuntimeError('Avatar preview did not start')
        yield
    finally:
        if child.poll() is None:child.terminate()
        child.wait()
def apply_hand_samples(path,guide):
    import numpy as np
    from scipy.spatial.transform import Rotation
    from importlib import import_module
    from reviewed_hand import palm_basis
    interpolate=import_module("fit-bim-reviewed-arms").interpolate
    clip=read(path); frames=clip['frames']
    for side in ('left','right'):
        for start,end,ref in guide.get(side+'_hand',[]):
            if any(int(x)!=x for x in (start,end,ref)):raise ValueError('Noninteger hand sample')
            start,end,ref=map(int,(start,end,ref))
            if not (0<=start<=end<len(frames) and 0<=ref<len(frames)):raise ValueError('Invalid hand interval')
            sample=np.array(frames[ref][side]); basis,length=palm_basis(sample)
            shape=(sample-sample[0])@basis/length
            for i in range(start,end+1):
                if frames[i][side] is None:continue
                hand=np.array(frames[i][side]);orientation,scale=palm_basis(hand)
                frames[i][side]=(hand[0]+scale*(shape@orientation.T)).round(6).tolist()
        for start,on,off,end,digit,degrees in guide.get(side+"_spread",[]):
            indices=(start,on,off,end,digit)
            if (any(int(x)!=x for x in indices) or not 0<=start<=on<=off<=end<len(frames)
                or not 0<=digit<=4 or not -40<=degrees<=40):
                raise ValueError("Invalid finger spread")
            root=1+4*int(digit)
            for i in range(int(start),int(end)+1):
                frame=frames[i]
                if frame[side] is None:
                    continue
                weight=(i-start)/(on-start) if i<on else (end-i)/(end-off) if i>off else 1
                hand=np.array(frame[side])
                orientation,_=palm_basis(hand)
                joint=hand[root].copy()
                rotation=Rotation.from_rotvec(orientation[:,2]*math.radians(weight*degrees))
                hand[root+1:root+4]=joint+rotation.apply(hand[root+1:root+4]-joint)
                frame[side]=hand.round(6).tolist()
        keys=guide.get(side+"_palm",[])
        for i,frame in enumerate(frames):
            if not keys or not keys[0][0]<=i<=keys[-1][0] or frame[side] is None:
                continue
            hand=np.array(frame[side])
            rotation=Rotation.from_euler("xyz",interpolate(keys,i),degrees=True)
            frame[side]=(hand[0]+rotation.apply(hand-hand[0])).round(6).tolist()
            frame.get("imageFit",{}).get("palms",{}).pop(side,None)
    write(path,clip)

def validate_guide(guide, frames):
    scale = guide["armScale"]
    if len(scale) != 2 or not all(.85 <= value <= 1.25 for value in scale):
        raise ValueError("Invalid arm scale")
    for name, width in (("left", 6), ("right", 6), ("left_front", 3), ("right_front", 3),
                        ("head", 6), ("mouth", 3), ("left_palm", 4), ("right_palm", 4)):
        rows = guide.get(name, [])
        previous = -1
        for row in rows:
            if len(row) != width or not all(math.isfinite(x) for x in row):
                raise ValueError("Invalid track row for " + name)
            index = row[0]
            if index != int(index) or not previous < index < frames:
                raise ValueError("Invalid key index for " + name)
            previous = index

def select_new(batch,catalog,count):
    import re
    from urllib.parse import urlparse,parse_qs
    known_names=set(); known_ids=set()
    for f in (ROOT/'output').rglob('*.json'):
        known_names.add(f.stem.lower())
        if f.name in ('sample-lock.json','source.json','selection.json') and f.stat().st_size<2_000_000:
            known_ids.update(re.findall(r'"youtube_id"\s*:\s*"([\w-]{11})"',f.read_text(encoding='utf-8-sig',errors='ignore')))
    selected=[]
    for row in sorted(read(catalog),key=lambda r:hashlib.sha256((batch.name+r['id']).encode()).digest()):
        slug=row['title'].lower(); url=row.get('video_url','')
        vid=parse_qs(urlparse(url).query).get('v',[''])[0]
        if not re.fullmatch('[a-z]+',slug) or not re.fullmatch(r'[\w-]{11}',vid) or vid in known_ids or slug in known_names:continue
        selected.append(dict(id=slug,english=row['title'],malay=row['title_ms'],url=row['source_url'],video_url=url,youtube_id=vid))
        known_ids.add(vid);known_names.add(slug)
        if len(selected)==count:break
    if len(selected)!=count:raise ValueError('Too few unseen MFD references')
    write(batch/'selection.json',selected)
def decision_schema():
    numbers={"type":"array","items":{"type":"number"}}
    track={"type":"array","items":numbers}
    props={name:track for name in ("left","right","left_front","right_front","head","mouth","left_hand","right_hand",
                                  "left_palm","right_palm","left_spread","right_spread")}
    props["armScale"]=numbers
    anchor_fields={
        "frames":numbers,"side":{"enum":["left","right"],"type":"string"},
        "marker":{"enum":["wrist","palm","index","middle","knuckle"],"type":"string"},
        "anchor":{"enum":["body","crown","forehead","temple","cheek","chin","other_palm","other_knuckle","other_wrist","other_forearm"],"type":"string"},
        "offset":numbers,"elbow":numbers,
    }
    props["targets"]={"type":"array","items":{"type":"object","properties":anchor_fields,
                      "required":list(anchor_fields),"additionalProperties":False}}
    return {"type":"object","additionalProperties":False,"properties":{"decision":{"enum":["accept","repair","hold"],"type":"string"},"finding":{"type":"string"},"guide":{"anyOf":[{"type":"null"},{"type":"object","additionalProperties":False,"properties":props,"required":list(props)}]}},"required":["decision","finding","guide"]}

def main(batch,catalog=None,count=6,max_repairs=2):
    batch=batch.resolve();batch.mkdir(parents=True,exist_ok=True)
    if not (batch/'selection.json').exists():
        if catalog is None or count < 1:raise ValueError('New batches require --catalog and a positive --count')
        select_new(batch,catalog,count)
    work=batch/'.work'; dest=batch/'candidates'; dest.mkdir(exist_ok=True)
    base=ROOT/'scripts/mfd-batch'; work.mkdir(exist_ok=True)
    if not (batch/'sample-lock.json').exists() or any(not (work/'source'/s['id']/'source.json').exists() for s in read(batch/'selection.json')):
        source=work/'source';source.mkdir(exist_ok=True);shutil.copyfile(base/'capture.cjs',source/'capture.cjs')
        run('node',source/'capture.cjs')
    if not (batch/'automatic/SHA256.json').exists():
        shutil.copyfile(base/'run-auto.py',work/'run-auto.py')
        run(sys.executable,work/'run-auto.py')
    samples=read(batch/'sample-lock.json')['selected_without_viewing']
    frozen=read(batch/'automatic/SHA256.json')
    for s in samples:
        dst=dest/(s['id']+'.json')
        source=batch/'automatic'/dst.name
        if frozen['files'][source.relative_to(ROOT).as_posix()]!=sha(source):raise ValueError('Original candidate changed')
        if not dst.exists(): shutil.copyfile(source,dst)
    base=ROOT/'scripts/mfd-batch'
    shutil.copyfile(base/'render.mjs',work/'review-render.mjs')
    shutil.copyfile(base/'compose.py',work/'review-compose.py')
    schema=work/'decision-schema.json'
    write(schema,decision_schema())
    def review(s):
        slug=s['id']; clip=dest/(slug+'.json'); sheets=sorted((work/'sheets').glob(slug+'-*.png')); fingerprint=hashlib.sha256((sha(clip)+''.join(sha(img) for img in sheets)).encode()).hexdigest(); cache=work/(slug+'-'+fingerprint+'-decision.json')
        if len(sheets)!=(s['count']+11)//12:raise ValueError('Incomplete visual evidence')
        if cache.exists():return read(cache)
        prompt=(base/"review-prompt.txt").read_text(encoding="utf8")
        if repairs_remaining == 0:
            prompt+="\nThis is the final replay. Return only accept or hold and set guide to null."
        cmd=[shutil.which('codex.cmd') or 'codex','exec','-m','gpt-6.1-terra','--output-schema',str(schema),'--skip-git-repo-check','--sandbox','read-only','--ephemeral','-o',str(cache.with_suffix('.txt'))]
        for image in sheets:cmd+=['-i',str(image)]
        with (work/(slug+'-provider.log')).open('a',encoding='utf8') as log:
            subprocess.run(cmd+['-'],input=prompt,text=True,encoding='utf8',stdout=log,stderr=log,check=True,timeout=360,cwd=ROOT)
        raw=cache.with_suffix('.txt').read_text(encoding='utf8').strip().removeprefix('```json').removesuffix('```').strip()
        result=json.loads(raw)
        if result['decision'] not in ('accept','repair','hold') or not result['finding'].strip():raise ValueError('Invalid visual decision')
        write(cache,result);return result
    for repairs_remaining in range(max_repairs,-1,-1):
        frozen['files']={p.relative_to(ROOT).as_posix():sha(p) for p in dest.glob('*.json') if p.name!='SHA256.json'}
        write(dest/'SHA256.json',frozen);run('node',work/'review-render.mjs');run(sys.executable,work/'review-compose.py')
        with ThreadPoolExecutor(max_workers=3) as pool: decisions=list(pool.map(review,samples))
        changed=False;records={}
        for s,d,r in zip(samples,decisions,frozen['recordings']):
            slug=s['id'];clip=dest/(slug+'.json');ok=d['decision']=='accept'
            if d['decision']=='repair' and repairs_remaining:
                try:
                    guide={k:v for k,v in (d['guide'] or {}).items() if v}
                    if not any(key != 'armScale' for key in guide):
                        raise ValueError("No supported correction in AI guide")
                    guide.setdefault("armScale",read(clip).get("armScale",[1,1]))
                    guide.update(input_sha256=sha(clip),localized=True)
                    validate_guide(guide,s['count'])
                    g=work/(slug+'-guide.json');write(g,guide)
                    tmp=work/(slug+'-revised.json')
                    run(sys.executable,ROOT/'scripts/fit-bim-reviewed-arms.py',clip,g,tmp)
                    apply_hand_samples(tmp,guide)
                    run('node',ROOT/'scripts/bim-bake-review-targets.mjs',tmp,g)
                    tmp.replace(clip);changed=True
                except (ValueError, subprocess.CalledProcessError) as error:
                    d={**d, 'finding':d['finding'] + " 本版修正参数未通过验证。"}
                    print(f"{slug}: rejected correction: {error}",file=sys.stderr,flush=True)
            records[slug]=dict(decision='accept' if ok else 'hold',reviewer='Codex visual review',finding=d['finding'],unresolved=[] if ok else [d['finding']],reviewed_frames=list(range(s['count'])),motion_sha256=sha(clip),source_sha256=r['source_frame_sequence_sha256'],video_sha256=sha(dest/(slug+'-comparison.mp4')))
        if not changed:
            write(batch/'ai-review.json',records);run(sys.executable,ROOT/'scripts/admit-bim-motion.py',batch);return
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('batch',type=Path)
    parser.add_argument('--catalog',type=Path)
    parser.add_argument('--count',type=int,default=6)
    parser.add_argument('--max-repairs',type=int,choices=range(3),default=2)
    args=parser.parse_args()
    with preview_server():
        main(args.batch,args.catalog,args.count,args.max_repairs)


