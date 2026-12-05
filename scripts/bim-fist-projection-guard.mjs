import { applyLandmarkPose } from '../extension/avatar/landmarks.js';
import { imagePoints } from '../extension/avatar/image-fit.js';
import { previewRig } from './bim-preview-rig.mjs';
import { Vector2 } from '../extension/avatar/vendor/three.module.js';

const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const { frames, previous, armScale, spans } = JSON.parse(Buffer.concat(input));
const { joints, hands, head } = await previewRig({ armScale });
const bases = [5, 9, 13, 17];

function project(frame, side) {
  head.rotation.set(frame.head?.pitch ?? 0, frame.head?.yaw ?? 0, frame.head?.roll ?? 0, 'ZXY');
  applyLandmarkPose(joints, hands, frame);
  return imagePoints(hands[side === 'left' ? 0 : 1]);
}

function residual(target, rendered) {
  const targetPalm = target[0].distanceTo(target[9]);
  const renderedPalm = Math.max(.001, rendered[0].distanceTo(rendered[9]));
  return bases.flatMap(base => [1, 2, 3].map(offset => {
    const index = base + offset;
    const seen = target[index].clone().sub(target[base]).divideScalar(targetPalm);
    const actual = rendered[index].clone().sub(rendered[base]).divideScalar(renderedPalm);
    return seen.distanceTo(actual);
  }));
}

const decisions = spans.map(({ side, start, targets }) => {
  let prior = 0, repaired = 0, bad = 0, count = 0;
  for (const [offset, xy] of targets.entries()) {
    const target = xy.map(([x, y]) => new Vector2(x, -y));
    const a = project(previous[start + offset], side);
    const b = project(frames[start + offset], side);
    const first = residual(target, a), second = residual(target, b);
    prior += first.reduce((sum, error) => sum + error, 0);
    repaired += second.reduce((sum, error) => sum + error, 0);
    // A small average gain must not hide a displaced wrist or a newly protruding fingertip.
    if (a[0].distanceTo(b[0]) > .025 || second.some((error, i) => i % 3 === 2 && error > first[i] + .14)) bad++;
    count += first.length;
  }
  return { prior: prior / count, repaired: repaired / count,
    accepted: repaired <= prior * .96 && bad <= targets.length / 5 };
});
console.log(JSON.stringify(decisions));
