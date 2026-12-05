import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from './vendor/three.module.js';
import { directionFrame, validateLandmarks, blendLandmarks, applyBodyLandmarks, findUnmarkedFingertipContacts } from './landmarks.js';
const points = count => Array.from({ length: count }, (_, i) => [i / 30, 1, 0]);
const frame = () => ({ pose: points(6), left: points(21), right: null });
test('landmark tracks reject corrupt coordinates and unbounded clips', () => {
  const clip = { format: 'landmarks-v1', fps: 20, frames: [frame(), frame()] };
  assert.equal(validateLandmarks(clip), clip);
  clip.frames[0].left[2][0] = NaN;
  assert.throws(() => validateLandmarks(clip));
  clip.frames = Array.from({ length: 302 }, frame); assert.throws(() => validateLandmarks(clip));
});
test('per-clip arm calibration accepts two bounded segment scales', () => {
  const clip = { format: 'landmarks-v1', fps: 20, frames: [frame(), frame()] };
  assert.equal(validateLandmarks({ ...clip, armScale: [1.1, 1.1] }).armScale[0], 1.1);
  for (const armScale of [[1.1], [1.1, 2], [1, '1.1'], null]) {
    assert.throws(() => validateLandmarks({ ...clip, armScale }), /Arm scales/);
  }
});
test('optional head and eye tracks blend independently and return to neutral', () => {
  const neutral = frame();
  const sleepy = { ...frame(), head: { pitch: .36, roll: -.12 }, eyesClosed: 1 };
  const clip = { format: 'landmarks-v1', fps: 20, frames: [neutral, sleepy] };
  assert.equal(validateLandmarks(clip), clip);
  assert.deepEqual(blendLandmarks(neutral, sleepy, .5).head, { pitch: .18, roll: -.06 });
  assert.equal(blendLandmarks(sleepy, neutral, .75).eyesClosed, .25);
  assert.deepEqual(blendLandmarks(neutral, { ...neutral, eyesClosed: 1 }, 1), { ...neutral, eyesClosed: 1 });
  assert.deepEqual(blendLandmarks(neutral, neutral, .5), neutral);
  assert.throws(() => validateLandmarks({ ...clip, frames: [neutral, { ...sleepy, head: { pitch: 3, roll: 0 } }] }), /Head pitch/);
  assert.throws(() => validateLandmarks({ ...clip, frames: [neutral, { ...sleepy, eyesClosed: 2 }] }), /Eye closure/);
  const expressive = { ...sleepy, head: { ...sleepy.head, yaw: .4 }, browFurrow: .8 };
  assert.equal(validateLandmarks({ ...clip, frames: [neutral, expressive] }).frames[1], expressive);
  assert.equal(blendLandmarks(neutral, expressive, .5).head.yaw, .2);
  assert.equal(blendLandmarks(expressive, neutral, .75).browFurrow, .2);
  assert.throws(() => validateLandmarks({ ...clip, frames: [neutral, { ...expressive, head: { ...expressive.head, yaw: Infinity } }] }), /Head yaw/);
  assert.throws(() => validateLandmarks({ ...clip, frames: [neutral, { ...expressive, browFurrow: -1 }] }), /Brow furrow/);
});
test('mouth opening and tongue position are optional, bounded and blend back to neutral', () => {
  const neutral = frame(), expressive = { ...frame(), mouthOpen: .8, tongueOut: .6 };
  const clip = { format: 'landmarks-v1', fps: 20, frames: [neutral, expressive] };
  assert.equal(validateLandmarks(clip), clip);
  assert.deepEqual(blendLandmarks(neutral, expressive, .5), { ...neutral, mouthOpen: .4, tongueOut: .3 });
  assert.deepEqual(blendLandmarks(expressive, neutral, 1), { ...neutral, mouthOpen: 0, tongueOut: 0 });
  for (const key of ['mouthOpen', 'tongueOut']) {
    for (const amount of [-.1, 1.1, NaN, null, '0.5']) {
      assert.throws(() => validateLandmarks({ ...clip, frames: [neutral, { ...expressive, [key]: amount }] }), new RegExp(key));
    }
  }
});
test('contacts require tracked fingertips and fade across unmarked frames', () => {
  const a = { ...frame(), right: points(21) };
  const contact = { left: 8, right: 20, weight: 1 }, b = { ...a, contact };
  const clip = { format: 'landmarks-v1', fps: 20, frames: [a, b] };
  assert.equal(validateLandmarks(clip), clip);
  assert.deepEqual(blendLandmarks(a, b, .25).contact, { ...contact, weight: .25 });
  assert.deepEqual(blendLandmarks(b, a, .75).contact, { ...contact, weight: .25 });
  assert.equal(blendLandmarks(b, a, 1).contact, undefined);
  assert.equal(blendLandmarks(b, frame(), .5).contact, undefined);
  for (const invalid of [{ ...b, right: null }, { ...b, contact: { ...contact, right: 19 } }, { ...b, contact: { ...contact, weight: 2 } }]) {
    assert.throws(() => validateLandmarks({ ...clip, frames: [a, invalid] }), /Fingertip contact/);
  }
});

test('cheek contact blends into the near-nose gesture and fades out as the hand leaves', () => {
  const free = frame(), cheek = { ...free, cheekContact: { side: 'left', point: 2, weight: 1 } };
  const raised = { ...free, cheekContact: { ...cheek.cheekContact, nearNose: 1 } };
  const clip = { format: 'landmarks-v1', fps: 20, frames: [free, cheek, raised] };
  assert.equal(validateLandmarks(clip), clip);
  assert.equal(blendLandmarks(cheek, raised, .25).cheekContact.nearNose, .25);
  assert.deepEqual(blendLandmarks(raised, free, .75).cheekContact, { side: 'left', point: 2, weight: .25, nearNose: 1 });
  assert.equal(blendLandmarks(raised, free, 1).cheekContact, undefined);
  for (const invalid of [{ side: 'right' }, { point: 21 }, { weight: 1.2 }, { nearNose: -1 }]) {
    assert.throws(() => validateLandmarks({ ...clip, frames: [free, { ...free, cheekContact: { ...cheek.cheekContact, ...invalid } }] }));
  }
});
test('reviewed approaches preserve the target while fading and require the target hand for a palm', () => {
  const free = { ...frame(), right: points(21) }, eye = { side: 'right', point: 8, target: 'eye_outer', weight: 1 };
  const nearEye = { ...free, left: null, approach: eye };
  const nearPalm = { ...free, approach: { ...eye, target: 'other_palm_side' } };
  const valid = frames => validateLandmarks({ format: 'landmarks-v1', fps: 20, frames });
  assert.doesNotThrow(() => valid([nearEye, nearPalm]));
  assert.deepEqual(blendLandmarks(nearPalm, free, .75).approach, { ...nearPalm.approach, weight: .25 });
  assert.equal(blendLandmarks(nearEye, nearPalm, .5).approach, undefined);
  assert.throws(() => valid([{ ...nearPalm, left: null }, free]), /reviewed approach/);
  assert.throws(() => valid([{ ...nearPalm, contact: { left: 8, right: 8, weight: 1 } }, free]), /reviewed approach/);
});
test('image-plane fit fades and cannot place a hand without a tracked sample', () => {
  const a = { ...frame(), right: points(21) };
  const b = { ...a, imageFit: { wrists: { right: [-.2, .4, 1] }, hands: .6,
    eyes: { right: ['right_eye', 8, -.08, .02, 1] } } };
  const clip = frames => ({ format: 'landmarks-v1', fps: 20, frames });
  assert.doesNotThrow(() => validateLandmarks(clip([a, b])));
  const middle = blendLandmarks(a, b, .5);
  assert.deepEqual(middle.imageFit.wrists.right, [-.2, .4, .5]);
  assert.deepEqual(middle.imageFit.eyes.right, ['right_eye', 8, -.08, .02, .5]);
  assert.equal(middle.contact, undefined);
  assert.throws(() => validateLandmarks(clip([a, { ...b, right: null }])), /source-image fit/);
  assert.throws(() => validateLandmarks(clip([a, { ...b, imageFit: { palms: { right: [1, 1] } } }])), /source-image fit/);
});
test('review flags sustained image-space proximity even with uncertain depth', () => {
  const a = { ...frame(), right: points(21).map(([x, y, z]) => [x, y + 1, z]) };
  for (const other of [4, 12, 16, 20]) a.left[other][1] -= .5;
  a.right[20] = [a.left[8][0], a.left[8][1], 2];
  const frames = [a, a, a, frame(), a];
  assert.deepEqual(findUnmarkedFingertipContacts(frames), [{ start: 0, end: 2, left: 8, right: 20 }]);
  frames[1] = { ...a, contact: { left: 8, right: 20, weight: 1 } };
  assert.deepEqual(findUnmarkedFingertipContacts(frames), []);
});
test('palm frames have proper handedness and map the long axis without reflection', () => {
  assert.deepEqual(directionFrame(new T.Vector3(), new T.Vector3()).toArray(), [0, 0, 0, 1]);
  for (const along of [new T.Vector3(1, 2, 3), new T.Vector3(1, 0, 0), new T.Vector3(0, 0, -1)]) {
    const q = directionFrame(new T.Vector3(1, 0, 0), along);
    assert.ok(new T.Vector3(0, 1, 0).applyQuaternion(q).distanceTo(along.clone().normalize()) < 1e-7);
    assert.ok(Math.abs(new T.Matrix4().makeRotationFromQuaternion(q).determinant() - 1) < 1e-7);
  }
});
test('interpolation preserves tracking gaps and body directions drive connected arms', () => {
  const a = frame(), b = frame(); b.pose[0][0] = 2;
  assert.equal(blendLandmarks(a, b, .5).pose[0][0], 1);
  assert.equal(blendLandmarks(a, b, .5).right, null);
  const figure = new T.Group(), joints = new Map();
  for (const [name, side] of [['L', 1], ['R', -1]]) {
    const shoulder = new T.Group(), elbow = new T.Group(); elbow.position.x = side * .28; figure.add(shoulder); shoulder.add(elbow); joints.set(`${name}_Shoulder`, shoulder); joints.set(`${name}_Elbow`, elbow);
  }
  const pose = [[1, 1, 0], [-1, 1, 0], [1, 0, 0], [-1, 0, 0], [1, 0, 1], [-1, 0, 1]];
  applyBodyLandmarks(joints, { pose });
  for (const [name, side] of [['L', 1], ['R', -1]]) {
    assert.ok(new T.Vector3(side, 0, 0).applyQuaternion(joints.get(`${name}_Shoulder`).getWorldQuaternion(new T.Quaternion())).distanceTo(new T.Vector3(0, -1, 0)) < 1e-7);
    assert.ok(new T.Vector3(side, 0, 0).applyQuaternion(joints.get(`${name}_Elbow`).getWorldQuaternion(new T.Quaternion())).distanceTo(new T.Vector3(0, 0, 1)) < 1e-7);
  }
});
