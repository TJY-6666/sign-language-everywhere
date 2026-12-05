import fs from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { applyLandmarkPose, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { previewRig } from './bim-preview-rig.mjs';

const [input, plan, output, report, mode] = process.argv.slice(2);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const clip = validateLandmarks(await read(input));
const targets = await read(plan);
const { joints, hands, head } = await previewRig(clip);
const world = node => node.getWorldPosition(new Vector3());
const changes = [];
const lastTurn = new Map();

function placeFinger(hand, base, directions, strength) {
  const previous = hand.slice(base, base + 4).map(point => new Vector3(...point));
  let joint = previous[0].clone();
  for (let j = 0; j < 3; j++) {
    const bone = previous[j + 1].clone().sub(previous[j]);
    const length = bone.length();
    const direction = bone.normalize().lerp(directions[j], strength);
    if (direction.lengthSq() < 1e-8) direction.copy(directions[j]);
    joint = joint.clone().add(direction.setLength(length));
    hand[base + j + 1] = joint.toArray();
  }
}

function pointIndex(frame, side, target) {
  const hand = frame[side];
  const index = hand.slice(5, 9).map(point => new Vector3(...point));
  if (target.donor !== 8) {
    const donor = target.donor - 3;
    const folded = index.slice(1).map((point, i) => point.clone().sub(index[i]).normalize());
    placeFinger(hand, donor, folded, target.weight);
  }
  const direction = new Vector3(...target.direction).normalize();
  placeFinger(hand, 5, [direction, direction, direction], target.weight);
  const handPoints = hand.map(coords => new Vector3(...coords));
  const palm = new Vector3();
  for (const i of [5, 9, 13, 17]) palm.addScaledVector(handPoints[i], .25);
  const indexSide = handPoints[5].clone().sub(palm);
  const palmLength = handPoints[9].distanceTo(handPoints[0]);
  const previous = lastTurn.get(side);
  const angleBefore = previous?.index === target.index-1 ? previous.angle : 0;
  let angle = 0, error = Infinity;
  for (let step = -12; step <= 12; step++) {
    const turn = step*Math.PI/12;
    const offset = indexSide.clone().applyAxisAngle(direction, turn).x/palmLength;
    const score = (offset-target.inset)**2 + .017*turn*turn + .018*(turn-angleBefore)**2;
    if (score < error) [angle,error] = [turn,score];
  }
  lastTurn.set(side, { index:target.index, angle });
  const pivot = handPoints[0];
  frame[side] = handPoints.map(point=>point.clone().sub(pivot)
    .applyAxisAngle(direction, angle*target.weight).add(pivot).toArray());
}

for (const target of targets) {
  const { index, side, point, region, weight } = target;
  const initial = clip.frames[index];
  const release = region === 'mouth-release';
  if (!initial[side] || initial.contact || initial.cheekContact || initial.approach ||
      (release || region === 'chin') && initial.imageFit?.hands) continue;
  const frame = structuredClone(initial);
  const sideIndex = side === 'left' ? 0 : 1;
  const label = sideIndex ? 'R' : 'L';
  const sign = sideIndex ? -1 : 1;
  const wrist = joints.get(label + '_Wrist');
  const elbow = joints.get(label + '_Elbow');
  const shoulder = joints.get(label + '_Shoulder');
  const marker = hands[sideIndex].landmarkBones[point];
  head.rotation.set(initial.head?.pitch ?? 0, initial.head?.yaw ?? 0, initial.head?.roll ?? 0, 'ZXY');
  applyLandmarkPose(joints, hands, initial);
  const eye = head.localToWorld(new Vector3(0, .113, .130));
  const mouth = head.localToWorld(new Vector3(0, .025, .123));
  const chin = head.localToWorld(new Vector3(0, -.088, .055));
  const eyesOnScreen = projectImage(eye);
  const mouthOnScreen = projectImage(mouth);
  const chinOnScreen = projectImage(chin);
  const exactFace = region === 'central-face' || region === 'brow-pair';
  const eyeOffset = exactFace ? .058 : .084;
  const across = projectImage(head.localToWorld(new Vector3(eyeOffset, .113, .117)))
    .distanceTo(projectImage(head.localToWorld(new Vector3(-eyeOffset, .113, .117))));
  const reference = region === 'chin' ? chinOnScreen : region === 'mouth' || release ? mouthOnScreen : eyesOnScreen;
  const height = region === 'chin' ? mouthOnScreen.y - chinOnScreen.y : eyesOnScreen.y - mouthOnScreen.y;
  const placement = region==='face-landmark' ? head.localToWorld(new Vector3(...({
    2:[-.031,.025,.123],3:[.031,.025,.123],4:[0,-.077,.084],
  }[target.reference]))) : null;
  const goal = (placement ? projectImage(placement) : reference.clone()).add(new Vector2(target.offset[0]*across,
    target.offset[1]*(placement ? across : height)));
  const originalPoint = projectImage(world(marker));
  const before = originalPoint.distanceTo(goal);
  if (mode==='check') {
    changes.push({index,side,region,before});
    continue;
  }
  const midpoint = originalPoint.clone().lerp(goal, weight);
  const oldWrist = world(wrist);

  // Bake the adjustment into the motion so the old screen constraint cannot pull it back.
  for (const key of ['wrists', 'elbows', 'eyes', 'palms']) {
    if (frame.imageFit?.[key]) delete frame.imageFit[key][side];
  }
  if (frame.imageFit) delete frame.imageFit.hands;
  if (target.direction) pointIndex(frame, side, target);
  applyLandmarkPose(joints, hands, frame);
  const handOffset = world(marker).sub(world(wrist));
  const depth = region === 'chin' ? Math.max(.13, chin.z + .055 - handOffset.z)
    : region === 'mouth' ? Math.max(.15, mouth.z + .026 - handOffset.z)
    : region === 'face-sweep' ? Math.max(.23,eye.z+.092-handOffset.z)
    : exactFace ? Math.max(.24,eye.z+.068-handOffset.z)
    : placement ? Math.max(.196,placement.z+.076-handOffset.z) : .20;
  const wristDepth = release ? oldWrist.z : oldWrist.z + weight * (Math.min(.36, depth) - oldWrist.z);
  const pointDepth = wristDepth + handOffset.z;
  const scale = (viewDistance - pointDepth) / viewDistance;
  const destination = new Vector3(midpoint.x * scale, midpoint.y * scale + viewHeight, pointDepth).sub(handOffset);
  setWristPosition(joints, label, sign, destination, target.elbow, Boolean(placement)||exactFace);
  const origin = world(shoulder);
  const anchor = new Vector3(...frame.pose[sideIndex]);
  frame.pose[sideIndex + 2] = world(elbow).sub(origin).add(anchor).toArray();
  const rebased = world(wrist).sub(origin).add(anchor);
  const movement = rebased.clone().sub(new Vector3(...frame[side][0]));
  frame.pose[sideIndex + 4] = rebased.toArray();
  frame[side] = frame[side].map(coords => new Vector3(...coords).add(movement).toArray());
  applyLandmarkPose(joints, hands, frame);
  const finalPoint = projectImage(world(marker));
  const after = finalPoint.distanceTo(goal);
  if (after > before + .006) continue;
  clip.frames[index] = frame;
  const change = { index, side, region, point, donor: target.donor ?? point, weight, before, after };
  if (release) Object.assign(change, { beforeHigh: originalPoint.y - goal.y, afterHigh: finalPoint.y - goal.y });
  changes.push(change);
}

if (mode!=='check') await fs.writeFile(output, JSON.stringify(validateLandmarks(clip)));
await fs.writeFile(report, JSON.stringify(changes, null, 2));
