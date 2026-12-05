"""Rerun specified frozen MFD candidates through the local physics solver and playback audit."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib
from pathlib import Path
import subprocess
import tempfile

from mfd_release_replay import replay


batch = importlib.import_module('redo-mfd-release')
gate = batch.gate
preview = importlib.import_module('review-mfd-batch').preview_server
read, write = batch.read, batch.write
root = Path(__file__).resolve().parent.parent


def rerun(before, output, names, *, clearance_only=False, tracking_audit=None):
    if tracking_audit is not None:
        rows = read(tracking_audit)
        selected = [r for r in rows if {c['issue'] for c in r['physics']['checks']} == {'continuity'}]
        if names and set(names) != {r['id'] for r in selected}:
            raise ValueError('Tracking sweep must match the locked continuity-only cohort')
        names = names or [r['id'] for r in selected]
        local_review = {r['id']: dict(id=r['id'], name=r['name'], frames=r['source_frames'],
                                      source_sha256=r['source_sha256'], after_sha256=r['motion_sha256'],
                                      prior_finding=r['prior_visual_finding']) for r in selected}
    else:
        local_review = {row['id']: row for row in read(before/'local-review.json')}
    sources = root/'output/mfd-100'
    observations = root/'output/mfd-arm-rerun/.work/observations'
    if before == output or len(set(names)) != len(names) or any(not local_review.get(slug, {}).get('after_sha256') for slug in names):
        raise ValueError('Specify distinct previously rerun candidates and a separate output folder.')
    (output/'candidates').mkdir(parents=True, exist_ok=True)
    (output/'.work').mkdir(exist_ok=True)

    def solve(slug):
        prior = local_review[slug]
        motion = before/'candidates'/f'{slug}.json'
        note = observations/f'{slug}.json'
        source_fingerprint = hashlib.sha256()
        for i in range(prior['frames']):
            source_fingerprint.update(hashlib.sha256((sources/'.work/source'/slug/f'frame{i:03}.jpg').read_bytes()).digest())
        if source_fingerprint.hexdigest() != prior['source_sha256'] or read(note)['source_sha256'] != prior['source_sha256']:
            raise ValueError('Source evidence changed: '+slug)
        if gate.digest(motion.read_bytes()) != prior['after_sha256']:
            raise ValueError('Prior motion changed: '+slug)
        candidate = output/'candidates'/motion.name
        metrics = output/'.work'/f'{slug}-physics.json'
        with tempfile.TemporaryDirectory(prefix='mfd-physics-') as folder:
            variants = []
            modes = ('tracking',) if tracking_audit is not None else ('clearance',) if clearance_only else ('wrist','face')
            for mode in modes:
                path = Path(folder)/f'{mode}.json'
                report_path = Path(folder)/f'{mode}-report.json'
                solver = {'tracking':'bim-fit-tracking.mjs','clearance':'bim-fit-clearance.mjs'}.get(mode,'bim-fit-physics.mjs')
                subprocess.run(['node', root/'scripts'/solver, motion, note, path, report_path, mode], check=True)
                variants.append((mode,path,read(report_path)))

            def grade(variant):
                _, _, report = variant
                checks = report['after']['checks']
                collisions = {'head','neck','torso','oppositeForearm','oppositeHand'}
                hard = sum(r['samples'] for r in checks if r['issue'] in collisions)
                other = sum(r['samples'] for r in checks if r['issue'] not in collisions)
                return (not report['after']['passed'],hard,other,report.get('faceError') or 0)

            mode, best, physics = min(variants,key=grade)
            physics['selected_solver'] = mode
            physics['variant_summary'] = {variant[0]:grade(variant) for variant in variants}
            gate.atomic_write(candidate,best.read_bytes())
        write(metrics,physics)
        print(slug, 'pass' if physics['after']['passed'] else 'hold',
              [(row['side'],row['issue'],row['samples']) for row in physics['after']['checks']], flush=True)
        result = {key: prior[key] for key in ('id','name','frames','source_sha256','prior_finding')}
        if (clearance_only or tracking_audit is not None) and physics['before']['checks']:
            collision = [c for c in physics['before']['checks'] if c['issue'] in ('head','neck','torso','oppositeForearm','oppositeHand')]
            marker = max(collision or physics['before']['checks'],key=lambda c:c['samples'])['worstAtSeconds']
            focus = [round(marker*20)]*2
        else:
            focus = prior.get('chin_repairs', [{}])[0].get('frames', [0,prior['frames']-1])
        return {**result, 'before_sha256':prior['after_sha256'], 'after_sha256':gate.digest(candidate.read_bytes()),
                'physics':physics, 'release_repairs':[dict(source_release=focus,before=1,after=0)],
                'decision':'needs_visual_check' if physics['after']['passed'] else 'physics_hold'}

    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(solve, names))
    write(output/'local-review.json', rows)
    write(output/'result.json', dict(scanned=len(rows), frames_scanned=sum(row['frames'] for row in rows),
                                     corrected=names, physics_passed=[row['id'] for row in rows if row['physics']['after']['passed']],
                                     paid_model_calls=0, paid_model_credits=0))
    replay(before, output, sources, preview, read, write, gate.digest, examples=names[:4] if tracking_audit is not None else names)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('ids', nargs='*')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--clearance-only', action='store_true', help='Repair existing collision and continuity ranges while keeping the current movement')
    mode.add_argument('--tracking-audit', type=Path, help='Limit the rerun to the existing continuity-only audit cohort')
    args = parser.parse_args()
    if not args.ids and not args.tracking_audit:
        parser.error('Supply clip IDs or an existing tracking audit')
    rerun(args.before.resolve(), args.output.resolve(), args.ids, clearance_only=args.clearance_only, tracking_audit=args.tracking_audit)
