"""Apply source-supported face-height and visible hand-shape corrections."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import numpy as np

from bim_head_motion import apply_head_motion, head_motion_targets
from bim_raised_hand import brow_pair_targets, central_face_targets, face_landmark_targets, face_sweep_targets, raised_targets


SCRIPTS = Path(__file__).resolve().parent


def repair_source_physics(clip, rows):
    """Repair unsupported rest tracking and local jumps before fitting gestures."""
    def run(script, *args):
        return subprocess.run(['node',SCRIPTS/script,*args],encoding='utf-8',capture_output=True,check=True).stdout

    def score(report):
        hard=sum(item['samples'] for item in report['checks'] if item['issue']!='continuity')
        return hard,sum(item['samples'] for item in report['checks'])

    with TemporaryDirectory(prefix='bim-source-physics-') as temp:
        source,base,output,proof=(Path(temp)/file for file in ('source.json','base.json','output.json','report.json'))
        base.write_text(json.dumps(clip,allow_nan=False),encoding='utf-8')
        physics=json.loads(run('check-bim-physics.mjs','--dense',base))
        if physics['passed']:
            return clip,[]
        source.write_text(json.dumps(dict(rows=rows),allow_nan=False),encoding='utf-8')
        edits=[]
        stages = (('observed-motion',('idle-physics',)),('observed-motion',('boundary',)),
                  ('transition-jumps',()),('tracking',()),('clearance',()),('transition-jumps',()))
        for name,options in stages:
            if options==('idle-physics',) and not any(item['issue']=='torso' for item in physics['checks']):
                continue
            if name=='clearance' and all(item['issue']=='continuity' for item in physics['checks']):
                continue
            run(f'bim-fit-{name}.mjs',base,source,output,proof,*options)
            receipt=json.loads(proof.read_text(encoding='utf-8'))
            after=receipt.get('physics',receipt.get('after'))
            if name=='clearance' and max(receipt.get('maxMarkerDrift',[0]))>.13:
                continue
            if after['passed']:
                after=json.loads(run('check-bim-physics.mjs','--dense',output))
            if score(after)<score(physics):
                output.replace(base)
                physics=after
                edits.append(options[0] if options==('idle-physics',) else 'boundary-rest' if options else name)
            if physics['passed']:
                return json.loads(base.read_text(encoding='utf-8')),edits
    return clip,[]


def repair_observed_details(clip, rows, load_frame, *, protected=(), settle_idle=False):
    def load(path):
        return json.loads(path.read_text(encoding='utf-8'))

    def save(path, value):
        path.write_text(json.dumps(value,allow_nan=False),encoding='utf-8')

    def run(script, *args):
        completed = subprocess.run(['node',SCRIPTS/script,*args],encoding='utf-8',capture_output=True)
        if completed.returncode:
            raise RuntimeError(completed.stderr.strip() or f'{script} exited unsuccessfully')
        return completed.stdout

    report = []
    with TemporaryDirectory(prefix='bim-observed-') as temp:
        base, candidate, decision, guide = (Path(temp)/name for name in ('base.json','candidate.json','report.json','guide.json'))
        observations = Path(temp)/'observations.json'
        blocked=sorted(set(protected))
        save(observations,dict(rows=rows,protected=blocked))
        save(base,clip)
        planned = {(step['index'],step['side']):step for stage in
                   (raised_targets,central_face_targets,face_landmark_targets,face_sweep_targets,brow_pair_targets)
                   for step in stage(rows) if step['index'] not in blocked}
        raised = sorted(planned.values(), key=lambda step:(step['index'],step['side']))
        if raised and load_frame:
            heads = head_motion_targets((load_frame(i) for i in range(len(rows))),rows)
            heads = {index:value for index,value in heads.items() if index not in blocked}
            if heads:
                adjusted = apply_head_motion(load(base),heads)
                if adjusted!=clip:
                    save(candidate,adjusted)
                    proof = json.loads(run('check-bim-physics.mjs','--dense',candidate))
                    if proof['passed']:
                        clip = adjusted
                        save(base,clip)
                        report.append(dict(mode='head-direction',frames=[min(heads),max(heads)],accepted=True))
            if raised:
                save(guide,raised)
                run('bim-fit-face-targets.mjs',base,guide,candidate,decision)
                changed = load(decision)
                meaningful = [r for r in changed if r['before']-r['after']>.013]
                if len(meaningful)>=4 and np.median([r['before']-r['after'] for r in changed])>.008:
                    proof = json.loads(run('check-bim-physics.mjs','--dense',candidate))
                    if proof['checks'] and {item['issue'] for item in proof['checks']} == {'continuity'}:
                        smoothed = Path(temp)/'continuity.json'
                        run('bim-fit-transition-jumps.mjs',candidate,observations,smoothed,decision)
                        checked = json.loads(run('check-bim-physics.mjs','--dense',smoothed))
                        if checked['passed']:
                            run('bim-fit-face-targets.mjs',smoothed,guide,'',decision,'check')
                            recheck = {(r['index'],r['side']):r['before'] for r in load(decision)}
                            if all(recheck.get((r['index'],r['side']),1.)<=r['after']+.016 for r in meaningful):
                                candidate.write_bytes(smoothed.read_bytes())
                                proof = checked
                    if proof['passed']:
                        clip = load(candidate)
                        save(base,clip)
                        indices = [r['index'] for r in meaningful]
                        modes = sorted({r['region'] for r in meaningful})
                        report.append(dict(mode='face-anchors',regions=modes,frames=[min(indices),max(indices)],accepted=True))
        run('bim-fit-visible-digits.mjs',base,observations,candidate,decision)
        digits=load(decision)
        if digits.get('amount') and digits['physics']['passed']:
            clip=load(candidate)
            save(base,clip)
            report.append(dict(mode='visible-digits',accepted=True,**{k:digits[k] for k in ('before','after')}))
        else:
            run('bim-fit-observed-motion.mjs',base,observations,candidate,decision,'shape-only')
            shape=load(decision)
            if shape.get('trial') and shape['physics']['passed']:
                clip=load(candidate)
                save(base,clip)
                report.append(dict(mode='observed-hand-shape',accepted=True,
                   before=shape['before']['shapeFit'],after=shape['after']['shapeFit']))
        run('bim-fit-observed-motion.mjs',base,observations,candidate,decision,'forearm')
        forearm=load(decision)
        if forearm['trial'] and forearm['physics']['passed']:
            clip=load(candidate)
            save(base,clip)
            report.append(dict(mode='forearm-route',accepted=True,
                before=forearm['before']['elbowFit'],after=forearm['after']['elbowFit']))
        run('bim-fit-observed-motion.mjs',base,observations,candidate,decision,'wrist-route')
        wrist=load(decision)
        if wrist['trial'] and wrist['physics']['passed']:
            clip=load(candidate)
            save(base,clip)
            report.append(dict(mode='wrist-route',accepted=True,
                before=wrist['before']['wristFit'],after=wrist['after']['wristFit']))
        if settle_idle and not blocked:
            run('bim-fit-observed-motion.mjs',base,observations,candidate,decision,'idle')
            idle=load(decision)
            if idle.get('trial') and idle['physics']['passed']:
                clip=load(candidate)
                report.append(dict(mode='idle-arm',accepted=True,**idle['trial']))
    return clip,report
