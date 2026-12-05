import test from 'node:test';
import assert from 'node:assert/strict';
import { joinBimClips } from './join-bim-clips.mjs';

const frame = () => ({
  pose: [[.18,0,0],[-.18,0,0],[.2,-.28,0],[-.2,-.28,0],[.21,-.52,0],[-.21,-.52,0]],
  left: null, right: null,
});
const clip = (...frames) => ({format:'landmarks-v1', fps:20, frames});
const straightHand = wrist => Array.from({length:21}, (_,i) => [
  wrist[0] + (i ? Math.ceil(i/4)*.012 : 0),
  wrist[1] + (i ? ((i-1)%4+1)*.02 : 0),
  wrist[2],
]);

test('direct join preserves leading, trailing and internal identical samples', () => {
  const a = clip(frame(), frame(), frame()), b = clip(frame(), frame());
  const result = joinBimClips([a,b]);
  assert.deepEqual(result.frames,[...a.frames,...b.frames]);
  assert.deepEqual(result.joins, [{afterFrame:2,transitionFrames:0}]);
});

test('opposite bent arm directions are bridged without collapsing the forearm or claiming touch', () => {
  const a = frame(), b = frame();
  a.pose[5] = [-.2,-.28,.25];
  b.pose[5] = [-.2,-.28,-.25];
  const joined = joinBimClips([clip(a,a),clip(b,b)]);
  assert.ok(joined.joins[0].transitionFrames > 0);
  assert.deepEqual(joined.frames.slice(0,2),[a,a]);
  assert.deepEqual(joined.frames.slice(-2),[b,b]);
  for (const f of joined.frames.slice(2,-2)) {
    const length = Math.hypot(...f.pose[5].map((p,i) => p-f.pose[3][i]));
    assert.ok(Math.abs(length-.25)<1e-6);
    assert.equal(f.contact,undefined);
    assert.equal(f.cheekContact,undefined);
    assert.equal(f.eyesClosed,undefined);
  }
});

test('hand acquisition uses gradual tracking weights and preserves fingertip offsets', () => {
  const a = frame(), b = frame();
  b.right = straightHand(b.pose[5]);
  const joined = joinBimClips([clip(a,a),clip(b,b)]);
  const inserted = joined.frames.slice(2,-2);
  assert.deepEqual(inserted.map(f=>f.rightTrackingWeight),[.25,.5,.75]);
  for (const f of inserted) {
    assert.deepEqual(f.right[0], f.pose[5]);
    assert.ok(Math.abs(f.right[8][1]-b.right[8][1]) < 1e-7);
  }
});

test('equivalent contact annotations join directly, and a necessary bridge releases the outgoing anchor', () => {
  const a = frame(), b = frame();
  for (const f of [a,b]) f.right = straightHand(f.pose[5]);
  a.cheekContact = {side:'right', point:8, weight:1};
  b.cheekContact = {weight:1, point:8, side:'right'};
  assert.equal(joinBimClips([clip(a,a),clip(b,b)]).joins[0].transitionFrames, 0);
  b.eyesClosed = 1;
  b.cheekContact.point = 4;
  const inserted = joinBimClips([clip(a,a),clip(b,b)]).frames.slice(2,-2);
  assert.deepEqual(inserted.map(f => f.cheekContact?.point), [8,undefined,4]);
  assert.deepEqual(inserted.map(f => f.cheekContact?.weight), [.5,undefined,.5]);
  assert.deepEqual(inserted.map(f => f.eyesClosed), [.25,.5,.75]);
});

test('rejects irreconcilable global arm scales and oversized output without truncating clips', () => {
  const c = clip(frame(),frame());
  assert.throws(()=>joinBimClips([c,{...c,armScale:[1.2,1.2]}]),/arm scale/);
  const long = clip(...Array.from({length:200},frame));
  assert.throws(()=>joinBimClips([long,long]),/301/);
});

test('a boundary change between near-eye and near-palm is released without claiming touch', () => {
  const a = frame(), b = frame();
  for (const f of [a,b]) {
    f.left = straightHand(f.pose[4]);
    f.right = straightHand(f.pose[5]);
  }
  a.approach = {side:'right', point:8, target:'eye_outer', weight:1};
  b.approach = {...a.approach, target:'other_palm_side'};
  const ca = clip(a,a), cb = clip(b,b);
  assert.equal(joinBimClips([ca, ca]).joins[0].transitionFrames, 0);
  const joined = joinBimClips([ca,cb]);
  const bridge = joined.frames.slice(2,-2);
  assert.deepEqual(bridge.map(f => f.approach?.target), ['eye_outer', undefined, 'other_palm_side']);
  assert.deepEqual(bridge.map(f => f.approach?.weight), [.5, undefined, .5]);
  assert.ok(bridge.every(f => f.contact === undefined && f.cheekContact === undefined));
  assert.deepEqual(joined.frames.slice(0,2), ca.frames);
  assert.deepEqual(joined.frames.slice(-2), cb.frames);
  const free = {...b};
  delete free.approach;
  const released = joinBimClips([ca, clip(free,free)]);
  assert.equal(released.frames.slice(3).some(f=>f.approach), false);
});
