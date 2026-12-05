"""Compare explicit source-convention hypotheses without changing runtime motion."""
import json
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation
from hand_pose import load_hand_mean, absolute_hand_pose

ROOT = Path(__file__).resolve().parents[1]


def candidates(motion):
    inverse = motion.copy()
    inverse[:, :30] *= -1
    basis = motion.copy()
    basis[:, :30].reshape(-1, 10, 3)[:, :, 1:] *= -1
    # Diagnostic hypotheses: absolute source hands, right-hand mirror undone.
    for value in (inverse, basis):
        value[:, 75:120].reshape(-1, 15, 3)[:, :, 1:] *= -1
    return inverse, basis


def main():
    output = ROOT / 'output/convention-probe'
    output.mkdir(parents=True, exist_ok=True)
    mean = load_hand_mean(ROOT / 'models/smplx/SMPLX_NEUTRAL.npz')
    with np.load(ROOT / 'models/smplx/SMPLX_NEUTRAL.npz', allow_pickle=False) as archive:
        rest = archive['J_regressor'] @ archive['v_template']
        parents = archive['kintree_table'][0].astype(np.int64)
    assert rest.shape == (55, 3) and all(0 <= parents[j] < j for j in range(1, 55))
    report = {'scope': 'Unverified source-convention hypotheses, not accepted production conversions or ASL validation.', 'samples': {}}
    for name in ('hello', 'thanks', 'book', 'plan'):
        clip = json.loads((ROOT / f'output/model-quality-bf16-six-seconds/{name}-official.json').read_text(encoding='utf8'))
        raw = np.asarray(clip['frames'], dtype=np.float32)
        original = raw.copy()
        inverse, basis = candidates(raw)
        # Mathematical checks validate operations, not their applicability to the release.
        source_r = Rotation.from_rotvec(raw[:, :30].reshape(-1, 3)).as_matrix()
        inverse_r = Rotation.from_rotvec(inverse[:, :30].reshape(-1, 3)).as_matrix()
        assert np.allclose(inverse_r, source_r.transpose(0, 2, 1), atol=1e-6)
        body_basis = np.diag([1., -1., -1.])
        basis_r = Rotation.from_rotvec(basis[:, :30].reshape(-1, 3)).as_matrix()
        assert np.allclose(basis_r, body_basis @ source_r @ body_basis, atol=1e-6)
        mirror = np.diag([-1., 1., 1.])
        source_hand = Rotation.from_rotvec(raw[:, 75:120].reshape(-1, 3)).as_matrix()
        candidate_hand = Rotation.from_rotvec(inverse[:, 75:120].reshape(-1, 3)).as_matrix()
        assert np.allclose(candidate_hand, mirror @ source_hand @ mirror, atol=1e-6)
        for label, value in [('current', absolute_hand_pose(raw, mean)), ('inverse', inverse), ('basis', basis)]:
            assert np.array_equal(value[:, 120:], raw[:, 120:]) and np.array_equal(raw, original)
            assert np.isfinite(value).all()
            pose = np.zeros((len(value), 55, 3))
            pose[:, 12:22] = value[:, :30].reshape(-1, 10, 3)
            rotation = Rotation.from_rotvec(pose.reshape(-1, 3)).as_matrix().reshape(-1, 55, 3, 3)
            position = np.broadcast_to(rest, (len(value), 55, 3)).copy()
            for joint in range(1, 55):
                parent = parents[joint]
                position[:, joint] = position[:, parent] + np.einsum('bij,j->bi', rotation[:, parent], rest[joint] - rest[parent])
                rotation[:, joint] = rotation[:, parent] @ rotation[:, joint]
            forward = position[:, [20, 21], 2] - position[:, 12:13, 2]
            report['samples'][f'{name}-{label}'] = {'text': clip['text'], 'wristsBehindNeckZ': int((forward < 0).sum()),
                'wristPositions': int(forward.size), 'meanForwardMetres': forward.mean(axis=0).tolist(),
                'maxWristHeightAboveHeadJointMetres': (position[:, [20, 21], 1] - position[:, 15:16, 1]).max(axis=0).tolist()}
            result = {**clip, 'frames': value.tolist(), 'handPose': 'smplx-absolute', 'diagnosticConvention': label,
                'accuracyReviewed': False, 'sourceConventionVerified': False}
            (output / f'{name}-{label}.json').write_text(json.dumps(result, allow_nan=False), encoding='utf8')
    (output / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
