import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { directionFrame, validateLandmarks } from '../extension/avatar/landmarks.js';
import { shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { reviewPairedTurns } from './check-bim-paired-turn.mjs';
import { setFinger } from './bim-fit-paired-hands.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';

const names = ['L', 'R'];
const dense = { samplesPerFrame: 8, meshStride: 1 };
const vector = values => new Vector3(...values);
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const ease = n => { const x = clamp(n, 0, 1); return x*x*(3-2*x); };
const palm = points => directionFrame(points[5].clone().sub(points[17]), points[9].clone().sub(points[0]));
const protectedFrame = frame => frame.contact || frame.cheekContact || frame.approach;

function twoBoneArm(shoulder, wrist, upper, lower, pole) {
  const axis = wrist.clone().sub(shoulder);
  const reach = clamp(axis.length(), Math.abs(upper-lower)+.009, upper+lower-.006);
  axis.normalize();
  const target = shoulder.clone().addScaledVector(axis, reach);
  const advance = (upper*upper + reach*reach - lower*lower) / (2*reach);
  const bend = pole.clone().sub(shoulder);
  bend.addScaledVector(axis, -bend.dot(axis)).setLength(Math.sqrt(Math.max(0, upper*upper-advance*advance)));
  return [shoulder.clone().addScaledVector(axis, advance).add(bend), target];
}

function sourceAt(turn, index) {
  const a = turn.route.findLast(row => row.index <= index) ?? turn.route[0];
  const b = turn.route.find(row => row.index >= index) ?? turn.route.at(-1);
  const mix = a.index === b.index ? 0 : (index-a.index)/(b.index-a.index);
  const wrists = a.wrists.map((xy, side) => xy.map((value, j) => value+(b.wrists[side][j]-value)*mix));
  const angle = a.turn + (b.turn-a.turn)*mix;
  const spreadAngle = Math.max(...turn.route.filter(row => turn.open.includes(row.index)).map(row => row.turn));
  const progress = index <= turn.gather.at(-1) ? 0 : clamp(angle / Math.max(.8, spreadAngle), 0, 1);
  return { wrists, progress };
}

function localHand(points) {
  const origin = points[0], inverse = palm(points).invert();
  return points.map(p => p.clone().sub(origin).applyQuaternion(inverse));
}

async function repair(clip, turns) {
  validateLandmarks(clip);
  const rig = await previewRig(clip);
  const hand = side => rig.hands[side].landmarkBones.map(world);
  const arm = (side, part) => world(rig.joints.get(names[side] + '_' + part));
  const report = [];
  for (const turn of turns) {
    const before = reviewPairedTurns(clip, [turn], rig);
    const [first, last] = turn.span;
    const start = Math.max(0, first-5);
    const end = Math.min(clip.frames.length-1, last+3);
    const anchorEnd = Math.min(clip.frames.length-1, last+7);
    const result = {mode:'open-palm-turn', frames:[start,end], focus:turn.crossings[0], accepted:false, before};
    report.push(result);
    if (!before.length) { result.reason = 'already matches the measured sequence'; continue; }
    if (clip.frames.slice(start, end+1).some(protectedFrame) ||
        turn.route.some((row, i) => i && row.index-turn.route[i-1].index > 4)) {
      result.reason = 'existing contact or an unsupported source gap';
      continue;
    }

    const references = turn.open.filter(i => sides.every(side => clip.frames[i][side]
      && (clip.frames[i][side + 'TrackingWeight'] ?? 1) >= .8));
    if (references.length < 3) { result.reason = 'no stable open hand reference'; continue; }
    const shapes = references.map(i => {
      pose(rig, clip.frames[i]);
      return sides.map((_, side) => localHand(hand(side)));
    });
    const shape = shapes[Math.floor(shapes.length/2)];
    const trials = [];
    if (before.every(issue=>issue.issue==='paired_straight_fingers_curl_on_gather')) {
      for (const strength of [.92,.76,.63]) {
        const frames = clip.frames.map((frame,i)=>{
          const weight = strength*Math.min(ease((i-start)/5),ease((turn.open[0]+2-i)/4));
          if (!weight) return frame;
          pose(rig,frame);
          const revised = structuredClone(frame);
          for (const [n,side] of sides.entries()) {
            const supported = turn.gather_straight[n];
            if (!frame[side] || !supported.length) continue;
            const points = hand(n);
            const orientation = palm(points);
            for (const base of supported) {
              const directions = [0,1,2].map(j=>shape[n][base+j+1].clone().sub(shape[n][base+j])
                .normalize().applyQuaternion(orientation));
              setFinger(points,base,directions,weight);
            }
            const anchor = vector(frame[side][0]);
            revised[side] = points.map(point=>point.clone().sub(points[0]).add(anchor).toArray());
            delete revised.imageFit?.palms?.[side];
          }
          return revised;
        });
        const next = { ...clip, frames };
        const findings = reviewPairedTurns(next,[turn],rig);
        if (findings.length) {
          trials.push({strength,findings});
          continue;
        }
        const physics = await auditPhysics(next,rig,dense);
        if (physics.passed) {
          clip = next;
          Object.assign(result,{accepted:true,after:[],physics});
          break;
        }
        trials.push({strength,physics:physics.checks});
      }
      if (result.accepted) continue;
    }
    // The boundary variant bridges from an intact endpoint if the original drops a wrist at lift-off.
    for (const anchored of [false, true]) {
      const stop = anchored ? anchorEnd : end;
      if (clip.frames.slice(end+1, stop+1).some(protectedFrame)) continue;
      for (const [depth,pole] of [[0,0],[0,.025],[0,-.015],[.018,0],[.018,.025],[.018,-.015],[-.018,0],[.034,0]]) {
        const next = {...clip, frames: clip.frames.slice()};
        for (let i = start+1; i < stop; i++) {
          const amount = Math.min(ease((i-start)/5), ease((stop-i)/(stop-last+3)));
          const { wrists, progress } = sourceAt(turn, i);
          const original = clip.frames[i];
          const anchor = i < first ? start : i > last-3 ? stop : i;
          pose(rig, anchored ? clip.frames[anchor] : original);
          const frame = structuredClone(original);
          const mid = (wrists[0][0]+wrists[1][0])/2;
          const level = (wrists[0][1]+wrists[1][1])/2;
          for (const [n, side] of sides.entries()) {
            const sign = n ? -1 : 1;
            const shoulder = arm(n,'Shoulder'), elbow = arm(n,'Elbow'), wrist = arm(n,'Wrist');
            const fromCenter = wrists[n][0]-mid;
            const z = .22 + .055*(1-progress) + depth;
            const imageScale = (viewDistance-z)/viewDistance;
            const x = (mid + fromCenter*(.79+.21*progress))*imageScale;
            const y = shoulderHeight + (level + .45*(wrists[n][1]-level))*imageScale;
            const wristTarget = new Vector3(x, y, z);
            const elbowPole = new Vector3(sign*(.275+.019*progress+pole),
              shoulderHeight-.22-.054*progress, .172*(1-progress));
            const [e,w] = twoBoneArm(shoulder,wristTarget,shoulder.distanceTo(elbow),elbow.distanceTo(wrist),elbowPole);
            const nextElbow=shoulder.clone().add(blendBone(elbow.clone().sub(shoulder),e.clone().sub(shoulder),amount));
            const nextWrist=nextElbow.clone().add(blendBone(wrist.clone().sub(elbow),w.sub(e),amount));
            const angle = progress * 1.39;
            const along = new Vector3(sign*Math.sin(angle), Math.cos(angle), .05+.09*Math.sin(Math.PI*progress)).normalize();
            const normal = new Vector3(-sign*(1-progress*.85), progress*.04, progress);
            const aim = directionFrame(along.clone().cross(normal.multiplyScalar(-sign)), along);
            const worldPoints = hand(n);
            const base = palm(worldPoints);
            const rotation = base.clone().slerp(aim,amount);
            const local = localHand(worldPoints);
            const offset = shoulder.clone().sub(vector(frame.pose[n]));
            frame.pose[n+2]=nextElbow.clone().sub(offset).toArray();
            frame.pose[n+4]=nextWrist.clone().sub(offset).toArray();
            frame[side] = local.map((p,j) => p.clone().lerp(shape[n][j],amount)
              .applyQuaternion(rotation).add(nextWrist).sub(offset).toArray());
            delete frame[side+'TrackingWeight'];
          }
          delete frame.imageFit;
          next.frames[i]=frame;
        }
        const findings = reviewPairedTurns(next,[turn],rig);
        if (findings.length) {
          trials.push({depth,pole,anchored,findings});
          continue;
        }
        const physics = await auditPhysics(next,rig,dense);
        if (physics.passed) {
          clip = next;
          Object.assign(result, {accepted:true, frames:[start,stop], depth, pole, anchored, physics, after:[]});
          break;
        }
        trials.push({depth,pole,anchored,physics:physics.checks});
      }
      if (result.accepted) break;
    }
    if (!result.accepted) Object.assign(result, {reason:'the revised sequence failed source or physics checks', trials});
  }
  return {clip, report};
}

const buffered = [];
for await (const part of process.stdin) buffered.push(part);
const { clip, turns } = JSON.parse(Buffer.concat(buffered));
console.log(JSON.stringify(await repair(clip, turns)));
