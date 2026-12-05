import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { applyLandmarkPose, validateLandmarks } from '../extension/avatar/landmarks.js';
import { previewRig } from './bim-preview-rig.mjs';

const [motionPath, guidePath] = process.argv.slice(2);
const clip = validateLandmarks(JSON.parse(await fs.readFile(motionPath, 'utf8')));
const guide = JSON.parse(await fs.readFile(guidePath, 'utf8'));
const editedSides = { left: new Set(), right: new Set() };
const { joints, hands, head } = await previewRig(clip);
const facialAnchors = {
  cheek: [.111, .063, .080],
  temple: [.124, .137, .079],
  forehead: [.053, .166, .117],
  crown: [.042, .262, .013],
  chin: [.026, .005, .103],
};
const markers = { wrist: 0, palm: 9, index: 8, middle: 12, knuckle: 5 };
const anchors = ['body', 'other_palm', 'other_knuckle', 'other_wrist', 'other_forearm', ...Object.keys(facialAnchors)];
const arm = side => side === 'left' ? 'L' : 'R';
const point = node => node.getWorldPosition(new Vector3());
const targets = guide.targets ?? [];
for (const { frames, side, marker, anchor, offset, elbow = [] } of targets) {
  assert.ok(frames.length === 4 && frames.every((n, i) => Number.isInteger(n) && n >= 0 &&
    n < clip.frames.length && (!i || n >= frames[i - 1])));
  assert.ok(['left', 'right'].includes(side) && Object.hasOwn(markers, marker) && anchors.includes(anchor));
  assert.ok(offset.length === 3 && offset.every((n, i) => Number.isFinite(n) &&
    Math.abs(n) <= (anchor === 'body' ? [.72, .68, .5][i] : anchor.startsWith('other_') ? .15 : .22)));
  assert.ok(elbow.length === 0 || elbow.length === 3 && elbow.every(n => Number.isFinite(n) && Math.abs(n) <= .7));
  for (let i = frames[0]; i <= frames[3]; i++) {
    if ((i === frames[0] && i < frames[1]) || (i === frames[3] && i > frames[2])) continue;
    assert.ok(!editedSides[side].has(i), 'Overlapping targets for one hand');
    editedSides[side].add(i);
  }
}

for (const [i, frame] of clip.frames.entries()) {
  const active = targets.filter(t => i >= t.frames[0] && i <= t.frames[3]);
  if (!active.length) continue;
  const { pitch = 0, roll = 0, yaw = 0 } = frame.head ?? {};
  head.rotation.set(pitch, yaw, roll, 'ZXY');
  applyLandmarkPose(joints, hands, frame);
  const goals = active.flatMap(({ frames: [start, on, off, end], side, marker, anchor, offset, elbow }) => {
    if (marker !== 'wrist' && !frame[side]) return [];
    const index = side === 'left' ? 0 : 1;
    const other = index ? 'left' : 'right';
    const weight = i < on ? (i - start) / (on - start) : i > off ? (end - i) / (end - off) : 1;
    if (!weight || (anchor.startsWith('other_') && !frame[other])) return [];

    let target;
    if (anchor === 'body') {
      target = new Vector3(0, 1.30, 0);
    } else if (anchor === 'other_forearm') {
      target = point(joints.get(`${arm(other)}_Elbow`)).lerp(point(joints.get(`${arm(other)}_Wrist`)), .5);
    } else if (anchor.startsWith('other_')) {
      target = point(hands[1 - index].landmarkBones[markers[anchor.slice(6)]]);
    } else {
      const [x, y, z] = facialAnchors[anchor];
      target = head.localToWorld(new Vector3(index ? -x : x, y, z));
    }
    target.add(new Vector3(...offset));
    const wrist = point(joints.get(`${arm(side)}_Wrist`));
    const tip = marker === 'wrist' ? wrist.clone() : point(hands[index].landmarkBones[markers[marker]]);
    return [{ index, goal: wrist.addScaledVector(target.sub(tip), weight), elbow, weight }];
  });
  for (const { index, goal, elbow: hint, weight } of goals) {
    const side = index ? 'right' : 'left';
    const prefix = arm(side);
    const shoulder = point(joints.get(prefix + '_Shoulder'));
    const oldElbow = point(joints.get(prefix + '_Elbow'));
    const oldWrist = point(joints.get(prefix + '_Wrist'));
    const upper = oldElbow.distanceTo(shoulder), lower = oldWrist.distanceTo(oldElbow);
    const axis = goal.sub(shoulder);
    const reach = Math.min(upper + lower - 1e-5, Math.max(Math.abs(upper - lower) + 1e-5, axis.length()));
    if (axis.lengthSq() < 1e-10) continue;
    axis.normalize();
    const bend = oldElbow;
    if (hint?.length) bend.lerp(new Vector3(hint[0], 1.30 + hint[1], hint[2]), weight);
    bend.sub(shoulder);
    bend.addScaledVector(axis, -bend.dot(axis));
    if (bend.lengthSq() < 1e-10) bend.crossVectors(axis, Math.abs(axis.y) > .9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0));
    const along = (upper ** 2 + reach ** 2 - lower ** 2) / (2 * reach);
    const elbow = axis.clone().multiplyScalar(along).add(bend.setLength(Math.sqrt(Math.max(0, upper ** 2 - along ** 2))));
    const wrist = axis.multiplyScalar(reach);
    const origin = new Vector3(...frame.pose[index]);
    frame.pose[index + 2] = origin.clone().add(elbow).toArray();
    frame.pose[index + 4] = origin.add(wrist).toArray();
    if (frame.imageFit) {
      delete frame.imageFit.hands;
      for (const field of ['wrists', 'elbows', 'eyes']) delete frame.imageFit[field]?.[side];
    }
  }
}

await fs.writeFile(motionPath, JSON.stringify(validateLandmarks(clip)));
