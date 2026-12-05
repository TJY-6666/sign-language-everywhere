// Render-space regression check for the reviewed 53-frame MFD Shy source.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as T from '../extension/avatar/vendor/three.module.js';
import { applyLandmarkPose, blendLandmarks, validateLandmarks } from '../extension/avatar/landmarks.js';
import { previewRig } from './bim-preview-rig.mjs';

const clip = validateLandmarks(JSON.parse(await readFile(process.argv[2] || 'output/mfd-shy-repair/shy.json')));
assert.equal(clip.frames.length, 53);
const { head, joints, hands } = await previewRig(clip);
let maxCheekGap = 0, maxNoseGap = 0, maxIndexStep = 0, maxStepFrame = 0;
let lastIndex;
assert.ok(clip.frames[20].eyesClosed > .85 && clip.frames[27].eyesClosed < .15,
  'Expected narrowed eyes near 1 s followed by reopening.');
assert.ok(clip.frames[28].head.pitch > clip.frames[15].head.pitch + .15,
  'Expected a later head dip.');
for (let sample = 0; sample <= (clip.frames.length - 1) * 4; sample++) {
  const time = sample / 4, index = Math.floor(time);
  const frame = blendLandmarks(clip.frames[index], clip.frames[Math.min(index + 1, clip.frames.length - 1)], time - index);
  head.rotation.set(frame.head?.pitch ?? 0, frame.head?.yaw ?? 0, frame.head?.roll ?? 0, 'ZXY');
  assert.ok(applyLandmarkPose(joints, hands, frame), `Unreachable contact at frame ${time}`);
  const tip = hands[1].fingertips[8].getWorldPosition(new T.Vector3());
  if (time >= 12 && time <= 21) {
    const thumb = hands[1].landmarkBones[2].getWorldPosition(new T.Vector3());
    maxCheekGap = Math.max(maxCheekGap, thumb.distanceTo(head.localToWorld(new T.Vector3(-.108, .061, .086))));
  }
  if (time >= 27 && time <= 31) {
    maxNoseGap = Math.max(maxNoseGap, tip.distanceTo(head.localToWorld(new T.Vector3(-.042, .080, .170))));
  }
  if (Number.isInteger(time)) {
    const step = lastIndex ? lastIndex.distanceTo(tip) : 0;
    if (step > maxIndexStep) { maxIndexStep = step; maxStepFrame = index; }
    lastIndex = tip;
  }
}
console.log(JSON.stringify({ frames: clip.frames.length, maxCheekGap, maxNoseGap, maxIndexStep, maxStepFrame }));
assert.ok(maxCheekGap <= .005, 'Right thumb missed the moving right cheek at frames 12–21.');
assert.ok(maxNoseGap <= .005, 'Right index missed the stand-off beside the nose at frames 27–31.');
// About one adult hand length per 50 ms; catches the original 0.37-unit jump at acquisition.
assert.ok(maxIndexStep < .20, `Inspect right-hand jump at frame ${maxStepFrame}.`);
