"""Isolate the released pose statistics and CPU decoder from text generation."""
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
from scipy.spatial.transform import Rotation

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tmp/robostar-src'))


def main():
    import torch
    from robostar.tokenizer import RoboSTARTokenizer
    from robostar.representation import denormalize_motion
    from hand_pose import load_hand_mean, absolute_hand_pose

    torch.set_num_threads(4)
    output = ROOT / 'output/pose-diagnosis'
    output.mkdir(parents=True, exist_ok=True)
    mean = np.load(ROOT / 'models/robostar/stats/mean133.npy', allow_pickle=False)
    std = np.load(ROOT / 'models/robostar/stats/std133.npy', allow_pickle=False)
    hand_mean = load_hand_mean(ROOT / 'models/smplx/SMPLX_NEUTRAL.npz')
    with np.load(ROOT / 'models/smplx/SMPLX_NEUTRAL.npz', allow_pickle=False) as archive:
        rest = archive['J_regressor'] @ archive['v_template']
        parents = archive['kintree_table'][0].astype(np.int64)
    assert rest.shape == (55, 3) and all(0 <= parents[j] < j for j in range(1, 55))

    def wrists(motion):
        pose = np.zeros((len(motion), 55, 3))
        pose[:, 12:22] = motion[:, :30].reshape(-1, 10, 3)
        rotation = Rotation.from_rotvec(pose.reshape(-1, 3)).as_matrix().reshape(-1, 55, 3, 3)
        position = np.broadcast_to(rest, (len(motion), 55, 3)).copy()
        for joint in range(1, 55):
            parent = parents[joint]
            position[:, joint] = position[:, parent] + np.einsum('bij,j->bi', rotation[:, parent], rest[joint] - rest[parent])
            rotation[:, joint] = rotation[:, parent] @ rotation[:, joint]
        relative = position[:, [20, 21], 2] - position[:, 12:13, 2]
        return {'wristPositions': relative.size, 'behindNeckZ': int((relative < 0).sum()),
                'meanForwardMetres': relative.mean(axis=0).tolist()}

    calibration = np.zeros((40, 133), dtype=np.float32)
    calibration[:, 14] = -.7; calibration[:, 17] = .7
    calibration[:, 19] = -.8; calibration[:, 22] = .8
    assert wrists(calibration)['behindNeckZ'] == 0, 'Known arms-forward control was interpreted backward.'
    samples = {'calibration': (calibration, 'Controlled arms-forward pose; not sign language'),
               'released-mean': (np.tile(mean, (40, 1)), 'Released dataset mean; no text generator or motion decoder')}
    report = {'scope': 'Pose reconstruction and decoder isolation, not a test of ASL meaning. No source-axis correction is applied to production.',
              'samples': {}, 'statisticsBlobChecks': {}}
    soke_file = output / 'soke-mean133.npy'
    if soke_file.is_file():
        soke = np.load(soke_file, allow_pickle=False)
        assert soke.shape == (133,) and np.isfinite(soke).all()
        samples['soke-mean'] = (np.tile(soke, (40, 1)), 'Independent SOKE dataset mean; diagnostic, not a runtime replacement')
        flipped = mean.copy()
        flipped[:30].reshape(10, 3)[:, 1:] *= -1
        report['bodyStatisticsComparison'] = {
            'rawMaxDifferenceRadians': float(np.abs(mean[:30] - soke[:30]).max()),
            'afterCandidateYZFlipMaxDifferenceRadians': float(np.abs(flipped[:30] - soke[:30]).max()),
            'scope': 'Different dataset means; approximate agreement after reflection is not proof of the release coordinate contract.'}
    for filename, expected in [('mean133.npy', '81eb3aa4a002b914f3548b67d11e525e287cac36'), ('std133.npy', '32ac7f6da3ae54ca7c682da8c583e8ac361c2a98')]:
        data = (ROOT / 'models/robostar/stats' / filename).read_bytes()
        oid = hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()
        assert oid == expected, 'Local statistics differ from the pinned public release.'
        report['statisticsBlobChecks'][filename] = oid

    # Use the original CPU loading entry point, independently of our streaming CUDA loader.
    tokenizer = RoboSTARTokenizer.from_pretrained(ROOT / 'models/robostar', device='cpu').eval()
    dictionary = json.loads((ROOT / 'models/robostar/retrieval/word2code.json').read_text(encoding='utf8'))
    with torch.inference_mode():
        for word in ('HELLO', 'BOOK'):
            entry = dictionary[word]
            codes = {part: torch.tensor([entry[key]], dtype=torch.long) for part, key in [('body', 'body'), ('left', 'lhand'), ('right', 'rhand')]}
            assert len({tensor.shape[1] for tensor in codes.values()}) == 1
            array = denormalize_motion(tokenizer.decode(codes)[0].numpy(), mean, std)
            samples['dictionary-' + word.lower()] = (array, f'Released {word} dictionary codes; no text generator')
        original = json.loads((ROOT / 'output/model-quality-fp32/probe-report.json').read_text(encoding='utf8'))
        record = next(row for row in original['results'] if row['sample'] == 'book' and row['mode'] == 'official')
        codes = {part: torch.tensor([values], dtype=torch.long) for part, values in record['codes'].items()}
        cpu = denormalize_motion(tokenizer.decode(codes)[0].numpy(), mean, std)
        saved = np.asarray(json.loads((ROOT / 'output/model-quality-fp32/book-official.json').read_text(encoding='utf8'))['frames'], dtype=np.float32)
        assert cpu.shape == saved.shape and np.isfinite(cpu).all()
        error = float(np.abs(cpu - saved).max())
        report['officialCpuVsCustomCudaDecoderMaxError'] = error
        report['officialCpuVsCustomCudaDecoderRmsError'] = float(np.sqrt(np.mean((cpu - saved) ** 2)))
        samples['official-cpu-book'] = (cpu, 'Original CPU loader and decoder; saved generated codes')
    for name, (motion, text) in samples.items():
        assert motion.shape[1] == 133 and np.isfinite(motion).all()
        report['samples'][name] = wrists(motion)
        clip = {'format': 'motion133', 'fps': 20, 'frames': absolute_hand_pose(motion, hand_mean).tolist(),
                'handPose': 'smplx-absolute', 'text': text, 'accuracyReviewed': False}
        (output / (name + '.json')).write_text(json.dumps(clip, allow_nan=False), encoding='utf8')
    (output / 'report.json').write_text(json.dumps(report, indent=2, allow_nan=False), encoding='utf8')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
