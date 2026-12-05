"""CPU-only comparison against the user's private SMPL-X neutral model."""
import hashlib
import argparse
import json
from pathlib import Path
import subprocess
import numpy as np
import torch
from smplx.lbs import lbs, batch_rodrigues
from smplx.vertex_ids import vertex_ids
from scipy.spatial.transform import Rotation

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--directory', type=Path, default=ROOT / 'output/model-quality')
    args = parser.parse_args()
    torch.set_num_threads(4)
    filename = ROOT / 'models/smplx/SMPLX_NEUTRAL.npz'
    destination = args.directory.resolve()
    with np.load(filename, allow_pickle=False) as archive:
        arrays = {key: np.asarray(archive[key]) for key in (
            'v_template', 'shapedirs', 'posedirs', 'J_regressor', 'kintree_table',
            'weights', 'hands_meanl', 'hands_meanr', 'f')}
    assert arrays['v_template'].shape == (10475, 3)
    assert arrays['shapedirs'].shape == (10475, 3, 400)
    assert arrays['posedirs'].shape == (10475, 3, 486)
    assert arrays['J_regressor'].shape == (55, 10475)
    assert arrays['weights'].shape == (10475, 55)
    assert arrays['f'].shape == (20908, 3) and arrays['f'].max() < 10475
    assert all(np.isfinite(value).all() for value in arrays.values())
    assert np.array_equal(arrays['kintree_table'][1], np.arange(55))
    assert all(arrays[key].shape == (45,) for key in ('hands_meanl', 'hands_meanr'))
    tensor = lambda value: torch.tensor(value, dtype=torch.float32)
    template = tensor(arrays['v_template'])
    # SMPL-X uses the first ten identity and the first ten expression directions.
    directions = tensor(np.concatenate((arrays['shapedirs'][..., :10], arrays['shapedirs'][..., 300:310]), axis=-1))
    pose_directions = tensor(arrays['posedirs'].reshape(-1, 486).T)
    regressor, weights = tensor(arrays['J_regressor']), tensor(arrays['weights'])
    parents = torch.tensor(arrays['kintree_table'][0].astype(np.int64), dtype=torch.long)
    parents[0] = -1
    mean = tensor(np.concatenate((arrays['hands_meanl'], arrays['hands_meanr'])))
    rest = regressor @ template
    nose = vertex_ids['smplx']['nose']
    assert rest[20, 0] > 0 and rest[21, 0] < 0, 'Reference left/right convention changed.'
    assert template[nose, 2] > rest[15, 2], 'Reference face does not point toward +Z.'
    report = {'scope': 'Private lockedhead_20230207 neutral asset, zero identity shape, official SMPL-X LBS on CPU; this tests motion reconstruction, not ASL meaning or exact training-asset identity.',
              'modelSha256': hashlib.sha256(filename.read_bytes()).hexdigest(),
              'vertices': len(template), 'joints': len(parents), 'device': 'cpu',
              'basis': {'leftWristRestX': float(rest[20, 0]), 'rightWristRestX': float(rest[21, 0]),
                        'noseForwardZFromHead': float(template[nose, 2] - rest[15, 2])}, 'samples': []}
    arrays['f'].astype(np.uint32).tofile(destination / 'reference-faces.bin')
    for sample in ('hello', 'book'):
        clip = json.loads((destination / f'{sample}-official.json').read_text(encoding='utf8'))
        frames = tensor(clip['frames'])
        assert frames.ndim == 2 and frames.shape[1] == 133 and torch.isfinite(frames).all()
        count = len(frames)
        pose = torch.zeros((count, 55, 3))
        pose[:, 12:22] = frames[:, :30].reshape(count, 10, 3)
        pose[:, 22] = frames[:, 120:123]
        pose[:, 25:55] = (frames[:, 30:120] + mean).reshape(count, 30, 3)
        absolute = frames.numpy().copy()
        absolute[:, 30:120] += mean.numpy()
        render_clip = {**clip, 'frames': absolute.tolist(), 'handPose': 'smplx-absolute'}
        (destination / f'{sample}-absolute.json').write_text(json.dumps(render_clip), encoding='utf8')
        local_rotations = Rotation.from_rotvec(pose.numpy().reshape(-1, 3)).as_matrix().reshape(count, 55, 3, 3)
        global_rotations = local_rotations.copy()
        for joint in range(1, 55):
            global_rotations[:, joint] = global_rotations[:, parents[joint].item()] @ local_rotations[:, joint]
        hand_rotations = {}
        for side, wrist, first in [('L', 20, 25), ('R', 21, 40)]:
            relative_hand = global_rotations[:, wrist].transpose(0, 2, 1)[:, None] @ global_rotations[:, first:first + 15]
            hand_rotations[side] = Rotation.from_matrix(relative_hand.reshape(-1, 3, 3)).as_quat().reshape(count, 15, 4).tolist()
        (destination / f'{sample}-hand-reference.json').write_text(json.dumps({'clip': render_clip, 'handRotations': hand_rotations}), encoding='utf8')
        shape = torch.cat((torch.zeros((count, 10)), frames[:, 123:133]), dim=-1)
        variants = {'reference': pose, 'missing_hand_mean': pose.clone(), 'reflected_body': pose.clone()}
        variants['missing_hand_mean'][:, 25:55] = frames[:, 30:120].reshape(count, 30, 3)
        variants['reflected_body'][:, 12:22, 1:] *= -1
        # Exercise the real browser converter, rather than a duplicate Python mapping.
        converted = subprocess.run(['node', '--input-type=module', '-e',
            "import {readFileSync} from 'node:fs'; import {sourceBodyAxis} from './extension/avatar/motion.js'; const rows=JSON.parse(readFileSync(0,'utf8')); const target={set:(...v)=>v}; process.stdout.write(JSON.stringify(rows.map(frame=>Array.from({length:10},(_,i)=>sourceBodyAxis(frame,i*3,target)))));"],
            input=json.dumps(clip['frames']), text=True, capture_output=True, check=True, cwd=ROOT)
        variants['current_body'] = pose.clone()
        variants['current_body'][:, 12:22] = tensor(json.loads(converted.stdout))
        results = {}
        with torch.inference_mode():
            for name, value in variants.items():
                vertices, joints = lbs(shape, value.reshape(count, 165), template, directions, pose_directions, regressor, parents, weights)
                assert vertices.shape == (count, 10475, 3) and joints.shape == (count, 55, 3)
                assert torch.isfinite(vertices).all() and torch.isfinite(joints).all()
                if name == 'reference':
                    vertices.numpy().astype(np.float32).tofile(destination / f'{sample}-reference-vertices.bin')
                results[name] = joints
        ref = results['reference']
        error = lambda actual, indices: (actual[:, indices] - ref[:, indices]).norm(dim=-1) * 1000
        missing = error(results['missing_hand_mean'], list(range(25, 55)))
        reflected = error(results['reflected_body'], [18, 19, 20, 21])
        current = error(results['current_body'], [18, 19, 20, 21])
        assert float(current.max()) < 0.001, 'Browser body-axis conversion differs from the reference.'
        body = batch_rodrigues(pose[:, 12:22].reshape(-1, 3))
        flipped = batch_rodrigues(variants['reflected_body'][:, 12:22].reshape(-1, 3))
        relative = body.transpose(1, 2) @ flipped
        degrees = torch.acos(((relative.diagonal(dim1=1, dim2=2).sum(-1) - 1) / 2).clamp(-1, 1)) * 180 / torch.pi
        report['samples'].append({'sample': sample, 'text': clip['text'], 'frames': count,
                                  'wristsBehindNeckZ': int((ref[:, [20, 21], 2] < ref[:, 12:13, 2]).sum()), 'wristFrameCount': count * 2,
                                  'missingHandMeanJointErrorMm': {'mean': float(missing.mean()), 'max': float(missing.max())},
                                  'reflectedBodyElbowWristErrorMm': {'mean': float(reflected.mean()), 'max': float(reflected.max())},
                                  'currentBodyElbowWristErrorMm': {'mean': float(current.mean()), 'max': float(current.max())},
                                  'reflectedBodyLocalRotationErrorDegrees': {'mean': float(degrees.mean()), 'max': float(degrees.max())}})
        (destination / f'{sample}-reference-joints.json').write_text(json.dumps({
            'fps': 20, 'text': clip['text'], 'basis': 'SMPL-X +X left, +Y up, +Z front',
            'parents': parents.tolist(), 'joints': ref.tolist(), 'accuracyReviewed': False}), encoding='utf8')
    (destination / 'reference-report.json').write_text(json.dumps(report, indent=2, allow_nan=False) + '\n', encoding='utf8')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
