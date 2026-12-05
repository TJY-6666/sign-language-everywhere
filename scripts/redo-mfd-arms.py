"""Rerun locked MFD candidates using local face, arm and forearm-layer evidence."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import importlib
import json
import os
from pathlib import Path
import subprocess
import sys

import cv2
import numpy as np

from bim_image_fit import runs
from bim_paired_motion import apply_paired_motion, scan_turn_rows
from reviewed_hand import PARENTS

face = importlib.import_module('redo-mfd-face')
pilot = face.pilot
read, write, sha = face.read, face.write, face.sha
SCRIPTS = Path(__file__).resolve().parent
SIDES = ('left', 'right')


def arm_targets(rows):
    upright = [{}, {}]
    layering = [{}, {}]
    tips = [8, 12, 16, 20]
    for i, row in enumerate(rows):
        width = row['width']
        if width < 30 or not row.get('face'):
            continue
        body = np.asarray(row['body'])
        face_points = np.asarray(row['face'])
        mouth = face_points[2:4].mean(axis=0)
        eye_mouth = mouth[1]-face_points[:2,1].mean()
        if eye_mouth < 12:
            continue
        mid = body[:2,:2].mean(axis=0)
        scale = np.array([.45,-.45])/width
        for front, hand in enumerate(row['hands']):
            if hand is None or hand['cost'] > .49:
                continue
            xy = np.asarray(hand['xy'])
            elbow = body[front+2,:2]
            axis = xy[0]-elbow
            y_up = -axis[1]
            height = (mouth[1]-xy[12,1])/eye_mouth
            if y_up < .48*width or y_up < .81*np.linalg.norm(axis) or not -2.1 < height < 2.7:
                continue
            front_guide = np.r_[axis*scale,(xy[0,0]-mid[0])*scale[0],(elbow[0]-mid[0])*scale[0],height]
            upright[front][i] = front_guide
            rear = 1-front
            support = row['hands'][rear]
            if support is None or support['cost'] > .60 or 'world_z' not in row:
                continue
            rear_xy = np.asarray(support['xy'])
            across = rear_xy[0]-body[rear+2,:2]
            if abs(across[0]) < max(.36*width,1.7*abs(across[1])):
                continue
            points = rear_xy[tips]-elbow
            amount = points @ axis / (axis @ axis)
            offsets = points-amount[:,None]*axis
            distances = np.linalg.norm(offsets,axis=1)/width
            n = int(np.argmin(distances))
            t = amount[n]
            if distances[n] > .085 or not .12 < t < .78:
                continue
            # Keep the depth ordering a hypothesis until it has agreement across consecutive views of the gesture.
            z_image = body[rear+4,2] - ((1-t)*body[front+2,2]+t*body[front+4,2])
            z_world = row['world_z'][rear+4] - ((1-t)*row['world_z'][front+2]+t*row['world_z'][front+4])
            local_depth = np.asarray(support['spatial'])[tips[n],2]/width
            if z_image/width-local_depth < .12 or z_world-.45*local_depth < .055:
                continue
            spatial = np.asarray(support['spatial'])
            layering[rear][i] = (tips[n],np.c_[amount,offsets*scale],across*scale,
                                 spatial[1:]-spatial[PARENTS])

    def guide(vector):
        return dict(axis=vector[:2].tolist(),wristX=float(vector[2]),elbowX=float(vector[3]),tipHeight=float(vector[4]))

    targets = []
    occupied = set()
    for rear, observations in enumerate(layering):
        for first,last in runs(sorted(observations)):
            if last-first < 5:
                continue
            point = Counter(observations[i][0] for i in range(first,last+1)).most_common(1)[0][0]
            for i in range(first,last+1):
                if i in occupied:
                    continue
                nearby = range(max(first,i-1),min(last,i+1)+1)
                t,x,y = np.median([observations[j][1][tips.index(point)] for j in nearby],axis=0)
                if not .08 < t < .88:
                    continue
                weight = min(1,(i-first+1)/4,(last-i+1)/4)
                targets.append(dict(index=i,side=SIDES[rear],point=point,mode='behind-forearm',t=float(t),offset=[float(x),float(y)],
                    weight=weight,frontArm=guide(np.median([upright[1-rear][j] for j in nearby],axis=0)),
                    supportAxis=np.median([observations[j][2] for j in nearby],axis=0).tolist(),
                    bones=np.median([observations[j][3] for j in nearby],axis=0).tolist()))
                occupied.add(i)
    for column, observations in enumerate(upright):
        for first,last in runs(sorted(set(observations)-occupied)):
            if last-first < 5:
                continue
            for i in range(first,last+1):
                nearby = range(max(first,i-1),min(last,i+1)+1)
                row = np.median([observations[j] for j in nearby],axis=0)
                targets.append(dict(index=i,side=SIDES[column],mode='raised-arm',
                    weight=min(1,(i-first+1)/4,(last-i+1)/4),frontArm=guide(row)))
    return targets


def retain_spans(rows):
    by_rule = {}
    for row in rows:
        key = (row['side'],row.get('region',row.get('mode','behind-forearm')))
        by_rule.setdefault(key,{})[row['index']] = row
    retained = []
    for (side,rule), items in by_rule.items():
        for start,end in runs(sorted(items)):
            stretch = [items[i] for i in range(start,end+1)]
            central = [r for r in stretch if r['weight']==1]
            if end-start < 3 or len(central)<2:
                continue
            if rule=='behind-forearm':
                if np.median([r['beforeDepthGap'] for r in central]) > -.025:
                    continue
                before = float(np.median([r['beforeDepthGap'] for r in central]))
                after = float(np.median([r['afterDepthGap'] for r in central]))
            else:
                before = float(np.median([r['before'] for r in central]))
                after = float(np.median([r['after'] for r in central]))
                if before < (.048 if rule=='raised-arm' else .062) or after > .75*before or before-after < .024:
                    continue
            retained.append(dict(side=side,rule=rule,frames=[start,end],before=before,after=after))
    return retained


def bake(batch, slug, previous, targets, solver, kind):
    counts = Counter(item['index'] for item in targets)
    targets = sorted((item for item in targets if counts[item['index']]==1),key=lambda item:item['index'])
    if not targets:
        return previous, [], 0
    plan = batch.work / f'{slug}-{kind}-plan.json'
    provisional = batch.work / f'{slug}-{kind}-try.json'
    scores = batch.work / f'{slug}-{kind}-scores.json'
    source = batch.work / f'{slug}-{kind}-from.json'
    write(plan, targets)
    write(source, previous)
    subprocess.run(['node', SCRIPTS/solver, source, plan, provisional, scores],check=True)
    raw = read(scores)
    applied = raw if kind=='face' else raw['changes']
    selected = retain_spans(applied)
    result = read(provisional)
    active = {i for item in selected for i in range(item['frames'][0],item['frames'][1]+1)}
    for i in range(len(result['frames'])):
        if i not in active:
            result['frames'][i] = previous['frames'][i]
    return result, selected, len(targets)


def rerun(before, output, sources, workers=4):
    samples = read(output/'sample-lock.json')['selected_without_viewing']
    prior = read(before/'ai-review.json')
    recordings = {r['id']:r for r in read(before/'candidates/SHA256.json')['recordings']}
    batch = pilot.Pilot(output,rolling=True,expected_count=len(samples))

    def repair(sample):
        slug=sample['id']
        original=before/'candidates'/f'{slug}.json'
        data=read(batch.work/'observations'/f'{slug}.json')
        source_hash=data['source_sha256']
        rows=data['rows']
        if sha(original)!=prior[slug]['motion_sha256'] or source_hash!=recordings[slug]['source_frame_sequence_sha256'] or len(rows)!=sample['count']:
            raise ValueError('Invalid locked source or previous motion: '+slug)
        original_motion=read(original)
        arms=arm_targets(rows)
        approaches=[target for side in SIDES for region in ('mouth','chin','head-index')
                    for target in face.measure(rows,side,region,allow_donor_remap=False)]
        # The face target wins on its frames. A layered forearm fit moves both sides.
        active = {(r['index'],r['side']) for r in approaches}
        arms = [r for r in arms if (r['index'],r['side']) not in active and
                (r['mode']!='behind-forearm' or all((r['index'],side) not in active for side in SIDES))]
        candidate, first, n_face=bake(batch,slug,original_motion,approaches,'bim-fit-face-targets.mjs','face')
        candidate, second, n_arms=bake(batch,slug,candidate,arms,'bim-fit-forearm-layer.mjs','arms')
        folder = sources/'.work/source'/slug
        def load_frame(index):
            return cv2.imread(str(folder/f'frame{index:03}.jpg'))

        turn_rows = scan_turn_rows(load_frame(i) for i in range(len(rows)))
        candidate, paired = apply_paired_motion(candidate, rows, load_frame, turn_rows=turn_rows)
        paired_edits = [dict(rule=r['mode']+'-approach-release', **r) for r in paired if r['accepted']]
        result=dict(id=slug,frames_scanned=len(rows),source_sha256=source_hash,before_sha256=sha(original),
                    edits=first+second+paired_edits,face_proposals=n_face,arm_proposals=n_arms,paired_motion=paired)
        if result['edits']:
            dest = batch.work/'source'/slug
            dest.mkdir(parents=True,exist_ok=True)
            for p in folder.iterdir():
                if p.is_file() and not (dest/p.name).exists():
                    os.link(p,dest/p.name)
            pilot.admission.atomic_write(batch.clip(slug),json.dumps(candidate,separators=(',',':'),
                                                                    allow_nan=False).encode('utf8'))
            result['after_sha256']=sha(batch.clip(slug))
        print('RULES',slug,n_face,n_arms,len(result['edits']),flush=True)
        return result

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results=list(pool.map(repair,samples))
    changed=[r['id'] for r in results if r['edits']]
    write(output/'local-repairs.json',results)
    write(output/'usage.json',dict(scanned=len(results),frames_scanned=sum(r['frames_scanned'] for r in results),
          changed=changed,additional_model_calls=0,additional_batch_credits=0))
    if changed:
        with pilot.batch_review.preview_server():
            batch.render(changed)
    captures, files = [], {}
    for slug in changed:
        capture=batch.capture(slug)
        assert capture['sha256']==sha(batch.clip(slug)) and capture['source_sha256']==recordings[slug]['source_frame_sequence_sha256']
        for path in (batch.clip(slug),batch.movie(slug)):
            files[path.relative_to(output).as_posix()]=sha(path)
        captures.append(capture)
    write(batch.work/'capture.json',captures)
    write(batch.dest/'SHA256.json',dict(recordings=[recordings[slug] for slug in changed],files=files))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--sources',type=Path)
    parser.add_argument('--scan-workers',type=int,default=4)
    args=parser.parse_args()
    sources=(args.sources or args.before).resolve()
    subprocess.run([sys.executable,SCRIPTS/'mfd-batch/scan-arm-evidence.py',args.before,args.output,
                    '--sources',sources,'--workers',str(args.scan_workers)],check=True)
    rerun(args.before.resolve(),args.output.resolve(),sources)
