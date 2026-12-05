import fs from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { applyLandmarkPose, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { previewRig } from './bim-preview-rig.mjs';

const [motion, plan, output, report] = process.argv.slice(2);
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const clip = validateLandmarks(await read(motion));
const targets = await read(plan);
const { joints, hands } = await previewRig(clip);
const world = node => node.getWorldPosition(new Vector3());
const forearmRadius = .039;
const clearance = .057;
const parents = [0, 1, 2, 3, 0, 5, 6, 7, 0, 9, 10, 11, 0, 13, 14, 15, 0, 17, 18, 19];
const changes = [];
const rejected = [];

function closest(point, start, end) {
  const axis = end.clone().sub(start);
  const t = Math.max(0, Math.min(1, point.clone().sub(start).dot(axis) / axis.lengthSq()));
  return { t, distance: point.distanceTo(start.clone().addScaledVector(axis, t)) };
}

function atDepth(screen, depth) {
  const scale = (viewDistance - depth) / viewDistance;
  return new Vector3(screen.x * scale, viewHeight + screen.y * scale, depth);
}

function trackHand(hand, observed, weight) {
  const original = hand.map(point => new Vector3(...point));
  const result = [original[0].clone()];
  for (const [i, parent] of parents.entries()) {
    const segment = original[i + 1].clone().sub(original[parent]);
    const size = segment.length();
    const direction = new Vector3(...observed[i]).normalize();
    const bend = segment.normalize().lerp(direction, weight);
    if (bend.lengthSq() < 1e-7) bend.copy(direction);
    result.push(result[parent].clone().add(bend.setLength(size)));
  }
  return result.map(point => point.toArray());
}

function saveArm(frame, sideIndex, origin, elbow, wrist) {
  const side = sideIndex ? 'right' : 'left';
  const offset = new Vector3(...frame.pose[sideIndex]).sub(origin);
  frame.pose[sideIndex + 2] = elbow.clone().add(offset).toArray();
  const localWrist = wrist.clone().add(offset);
  if (frame[side]) {
    const shift = localWrist.clone().sub(new Vector3(...frame[side][0]));
    frame[side] = frame[side].map(coords => new Vector3(...coords).add(shift).toArray());
  }
  frame.pose[sideIndex + 4] = localWrist.toArray();
}

function torsoOverlap(points) {
  return points.reduce((sum, point) => {
    if (point.y < .9 || point.y > 1.33) return sum;
    const radius = .27 - .13 * Math.abs(point.y - 1.20);
    const distance = Math.hypot(point.x, point.z / .60);
    return sum + Math.max(0, radius - distance)**2;
  }, 0);
}

function fitRaisedArm(frame, sideIndex, guide, weight) {
  const label = sideIndex ? 'R' : 'L';
  const side = sideIndex ? 'right' : 'left';
  const origin = world(joints.get(label + '_Shoulder'));
  const oldElbow = world(joints.get(label + '_Elbow'));
  const oldWrist = world(joints.get(label + '_Wrist'));
  const upper = oldElbow.distanceTo(origin), forearm = oldWrist.distanceTo(oldElbow);
  const oldDirection = oldWrist.clone().sub(oldElbow).normalize();
  const axis = new Vector2(...guide.axis).normalize();
  const heading = new Vector3(axis.x, axis.y, .13).normalize();
  const direction = oldDirection.clone().lerp(heading, weight).normalize().multiplyScalar(forearm);
  const head = joints.get('Head');
  const mouth = projectImage(head.localToWorld(new Vector3(0, .025, .123)));
  const eyes = projectImage(head.localToWorld(new Vector3(0, .113, .130)));
  const tipOffset = frame[side] ? projectImage(world(hands[sideIndex].landmarkBones[12])).y - projectImage(oldWrist).y : .14;
  const desiredY = mouth.y + guide.tipHeight * (eyes.y - mouth.y) - tipOffset;
  const screenWrist = projectImage(oldWrist).lerp(new Vector2(guide.wristX, desiredY), weight);
  const elbowX = projectImage(oldElbow).x * (1-weight) + guide.elbowX * weight;
  let best;
  for (let h = 0; h <= 30; h++) {
    const z = .11 + h*.005;
    const x = Math.max(-upper*.7, Math.min(upper*.7, elbowX*(viewDistance-z)/viewDistance-origin.x));
    const y = upper**2 - x*x - z*z;
    if (y < .0001) continue;
    const elbow = origin.clone().add(new Vector3(x, -Math.sqrt(y), z));
    const wrist = elbow.clone().add(direction);
    const error = projectImage(wrist).distanceToSquared(screenWrist)
      + .26 * (elbow.z-oldElbow.z)**2 + 3 * torsoOverlap([elbow, wrist, elbow.clone().lerp(wrist,.5)]);
    if (!best || error < best.error) best = { elbow, wrist, error };
  }
  if (!best) return;
  saveArm(frame, sideIndex, origin, best.elbow, best.wrist);
  for (const key of ['wrists', 'elbows', 'palms', 'eyes']) {
    if (frame.imageFit?.[key]) delete frame.imageFit[key][side];
  }
  if (frame.imageFit) delete frame.imageFit.hands;
  applyLandmarkPose(joints, hands, frame);
}

function alignSupportElbow(shoulder, wrist, elbow, reference, axis, weight) {
  const along = wrist.clone().sub(shoulder).normalize();
  const pivot = shoulder.clone().addScaledVector(along, elbow.clone().sub(shoulder).dot(along));
  const offset = elbow.clone().sub(pivot);
  const toward = new Vector2(...axis).normalize();
  const start = projectImage(wrist).sub(projectImage(elbow)).normalize();
  toward.lerpVectors(start, toward, weight).normalize();
  let best;
  for (let k = -30; k <= 30; k++) {
    const turn = k*Math.PI/60;
    const point = pivot.clone().add(offset.clone().applyAxisAngle(along,turn));
    const forearm = projectImage(wrist).sub(projectImage(point)).normalize();
    const error = .50 * (1-forearm.dot(toward)) + .31 * projectImage(point).distanceToSquared(reference)
      + .009 * turn*turn + 5 * torsoOverlap([point, point.clone().lerp(wrist,.4), point.clone().lerp(wrist,.75)]);
    if (!best || error < best.error) best = { point, error };
  }
  return best.point;
}

function raisedError(frame, sideIndex, guide) {
  const label = sideIndex ? 'R' : 'L';
  const side = sideIndex ? 'right' : 'left';
  const elbow = world(joints.get(label+'_Elbow')), wrist = world(joints.get(label+'_Wrist'));
  const screenWrist = projectImage(wrist);
  const forearm = screenWrist.clone().sub(projectImage(elbow));
  const goal = new Vector2(...guide.axis);
  const head = joints.get('Head');
  const mouth = projectImage(head.localToWorld(new Vector3(0,.025,.123)));
  const eyes = projectImage(head.localToWorld(new Vector3(0,.113,.130)));
  const tipY = frame[side] ? projectImage(world(hands[sideIndex].landmarkBones[12])).y : screenWrist.y+.14;
  return .40*Math.abs(screenWrist.x-guide.wristX)
    + .75*Math.abs(tipY-mouth.y-guide.tipHeight*(eyes.y-mouth.y))
    + .18*forearm.clone().normalize().distanceTo(goal.clone().normalize())
    + .65*Math.max(0,Math.min(.26,goal.length()*.84)-forearm.length());
}

for (const { index, side, point, t, offset, weight, bones, frontArm, supportAxis, mode } of targets) {
  const original = clip.frames[index];
  if (!original[side] || original.contact || original.cheekContact || original.approach) continue;
  const frame = structuredClone(original);
  const sideIndex = side === 'left' ? 0 : 1;
  const label = sideIndex ? 'R' : 'L';
  const fixed = sideIndex ? 'L' : 'R';
  const wrist = joints.get(label + '_Wrist');
  const elbow = joints.get(label + '_Elbow');
  const shoulder = joints.get(label + '_Shoulder');
  const hand = hands[sideIndex].landmarkBones;
  const fixedElbow = joints.get(fixed + '_Elbow');
  const fixedWrist = joints.get(fixed + '_Wrist');
  applyLandmarkPose(joints, hands, original);
  if (mode === 'raised-arm') {
    const before = raisedError(original,sideIndex,frontArm);
    fitRaisedArm(frame,sideIndex,frontArm,weight);
    const after = raisedError(frame,sideIndex,frontArm);
    clip.frames[index] = frame;
    changes.push({index,side,mode,weight,before,after});
    continue;
  }
  const oldTip = world(hand[point]);
  const oldElbow = projectImage(world(elbow));
  const beforeBegin = world(fixedElbow), beforeEnd = world(fixedWrist);
  const beforeT = closest(projectImage(oldTip), projectImage(beforeBegin), projectImage(beforeEnd)).t;
  const initialDepthGap = beforeBegin.z + (beforeEnd.z-beforeBegin.z)*beforeT - oldTip.z;
  if (frontArm) fitRaisedArm(frame, 1-sideIndex, frontArm, weight);
  const begin = world(fixedElbow), end = world(fixedWrist);
  const screenBegin = projectImage(begin), screenEnd = projectImage(end);
  const measured = screenBegin.clone().lerp(screenEnd, t);
  const offsetOnScreen = new Vector2(...offset);
  // The leading fingertip is partly hidden in the source. Favor the forearm's
  // centerline over the detector's estimate at the visible edge.
  measured.addScaledVector(offsetOnScreen, .45);
  const target = projectImage(oldTip).lerp(measured, weight);

  for (const key of ['wrists', 'elbows', 'palms', 'eyes']) {
    if (frame.imageFit?.[key]) delete frame.imageFit[key][side];
  }
  if (frame.imageFit) delete frame.imageFit.hands;
  if (bones) frame[side] = trackHand(frame[side], bones, weight);
  applyLandmarkPose(joints, hands, frame);
  const tip = world(hand[point]);
  const wristToTip = tip.clone().sub(world(wrist));
  const tipToPoints = hand.map(node => world(node).sub(tip));
  const layerT = closest(measured, screenBegin, screenEnd).t;
  let layerDepth = begin.z + (end.z-begin.z) * layerT - clearance;
  // Move the palm and any overlapping fingers together, clear of the visible forearm surface.
  for (let attempt = 0; attempt < 3; attempt++) {
    const anchor = atDepth(measured, layerDepth);
    let overlap = 0;
    for (const local of tipToPoints) {
      const digit = anchor.clone().add(local);
      const hit = closest(projectImage(digit), screenBegin, screenEnd);
      if (hit.distance > forearmRadius + .017) continue;
      const forearmDepth = begin.z + (end.z-begin.z) * hit.t;
      overlap = Math.max(overlap, digit.z + clearance - forearmDepth);
    }
    layerDepth -= overlap;
  }
  // A tilted forearm can be closer at a different point in 3D than in the image.
  // Keep the hand surface clear of the whole forearm, including near the elbow.
  for (let attempt = 0; attempt < 10; attempt++) {
    const anchor = atDepth(measured, layerDepth);
    const distance = Math.min(...tipToPoints.map(local => closest(anchor.clone().add(local), begin, end).distance));
    if (distance >= forearmRadius + .010) break;
    layerDepth -= .009;
  }
  let depth = oldTip.z + weight * (layerDepth - oldTip.z);
  for (let attempt = 0; attempt < 17; attempt++) {
    const anchor = atDepth(target, depth);
    const distance = Math.min(...tipToPoints.map(local => closest(anchor.clone().add(local), begin, end).distance));
    if (distance >= forearmRadius + .010) break;
    depth -= .010;
  }
  setWristPosition(joints, label, sideIndex ? -1 : 1, atDepth(target, depth).sub(wristToTip),
    [oldElbow.x, oldElbow.y + viewHeight - shoulderHeight, .80]);
  const origin = world(shoulder);
  const fittedWrist = world(wrist);
  const fittedElbow = supportAxis ? alignSupportElbow(origin, fittedWrist, world(elbow), oldElbow, supportAxis, weight) : world(elbow);
  saveArm(frame, sideIndex, origin, fittedElbow, fittedWrist);

  applyLandmarkPose(joints, hands, frame);
  const final = world(hand[point]);
  const location = projectImage(final);
  const hit = closest(location, screenBegin, screenEnd);
  const gap = begin.z + (end.z-begin.z)*hit.t - final.z;
  const near = hand.map(world).filter(p => closest(projectImage(p), screenBegin, screenEnd).distance < .051);
  const smallest = near.length ? Math.min(...near.map(p => closest(p, begin, end).distance)) : null;
  const screenError = location.distanceTo(target);
  if (screenError > .027 || world(fixedElbow).distanceTo(begin) > .002 || world(fixedWrist).distanceTo(end) > .002 ||
      weight === 1 && (gap < .052 || smallest === null || smallest < forearmRadius + .006)) {
    rejected.push({ index, weight, layerDepth, screenError, gap, smallest, projectedGap: hit.distance,
      intended: target.toArray(), actual: location.toArray() });
    continue;
  }
  clip.frames[index] = frame;
  changes.push({ index, side, point, weight, beforeDepthGap: initialDepthGap, afterDepthGap: gap,
    forearmClearance: smallest, projectedGap: hit.distance });
}

await fs.writeFile(output, JSON.stringify(validateLandmarks(clip)));
await fs.writeFile(report, JSON.stringify({ changes, rejected }, null, 2));
