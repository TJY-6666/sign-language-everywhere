import assert from 'node:assert/strict';
import test from 'node:test';
import { auditPhysics } from './check-bim-physics.mjs';
import { physicalIssues } from './bim-pose-physics.mjs';
import { reconnectTracking } from './bim-fit-tracking.mjs';

const neutral = {
  pose: [[.225,1.30,0],[-.225,1.30,0],[.34,1.06,.07],[-.34,1.06,.07],[.39,.83,.08],[-.39,.83,.08]],
  left: null, right: null,
};
const clip = (...frames) => ({ format:'landmarks-v1', fps:20, frames });

test('tracking fades across an unsupported gap and bridges only matching observed hands', () => {
  const palm = Array.from({length:21},(_,i)=>[.39+i*.02,.83,.08]);
  const tracked = {...neutral,left:palm};
  const long = [tracked,neutral,neutral,neutral,tracked,tracked].map(frame=>structuredClone(frame));
  reconnectTracking(long,'left',0,5);
  assert.equal(long[2].left,null);
  assert.equal(long[1].leftTrackingWeight,0);
  assert.equal(long[4].leftTrackingWeight,.44);
  assert.equal(long[5].leftTrackingWeight,.79);
  const short=[tracked,neutral,tracked].map(frame=>structuredClone(frame));
  reconnectTracking(short,'left',0,2,[{cost:.2},null,{cost:.2}]);
  assert.equal(short[1].left.length,21);
  assert.deepEqual(short[1].left[0],short[1].pose[4]);
  const unclear=[tracked,neutral,tracked].map(frame=>structuredClone(frame));
  reconnectTracking(unclear,'left',0,2,[{cost:.2},null,{cost:.8}]);
  assert.equal(unclear[1].left,null);
});

test('the real avatar clears rest and detects torso penetration and a jump at interpolated times', async () => {
  assert.deepEqual(await auditPhysics(clip(neutral,neutral)), { passed:true, samples:5, checks:[] });
  const crossing = structuredClone(neutral);
  crossing.pose[3] = [-.04,1.1,0];
  crossing.pose[5] = [.15,1.24,0];
  const audit = await auditPhysics(clip(neutral,crossing));
  const fine = await auditPhysics(clip(neutral,crossing), undefined, { samplesPerFrame:8, meshStride:1 });
  assert.equal(audit.passed,false);
  assert.equal(fine.samples,9);
  assert.equal(fine.passed,false);
  for (const issue of ['torso','continuity']) {
    const check = audit.checks.find(row=>row.issue===issue && row.side==='right');
    assert.ok(check.ranges.some(([, , start])=>start>0 && start<.05));
  }
});

test('the rounded elbow mesh clears a near-torso pose flagged by a full-radius ring', async () => {
  const frame = structuredClone(neutral);
  frame.pose[2][0] = .30;
  frame.pose[3][0] = -.30;
  frame.pose[4][0] = .35;
  frame.pose[5][0] = -.35;
  assert.equal((await auditPhysics(clip(frame,frame))).passed,true);
});

test('the gate rejects excessive bends and changed arm lengths relative to clip calibration', () => {
  assert.deepEqual(physicalIssues({ depth:{}, elbowDegrees:22, wristDegrees:114, upper:.28, lower:.25 }), []);
  assert.deepEqual(physicalIssues({ depth:{}, elbowDegrees:21, wristDegrees:115, upper:.28, lower:.25 },[1.1,1]),
    ['elbow','wrist','boneLength']);
});
