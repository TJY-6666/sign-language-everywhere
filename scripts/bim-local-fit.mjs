import fs from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { applyLandmarkPose, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { projectImage, shoulderHeight, viewHeight, viewDistance } from '../extension/avatar/image-fit.js';
import { previewRig } from './bim-preview-rig.mjs';

const [input, proposalsPath, output, report] = process.argv.slice(2);
const clip = validateLandmarks(JSON.parse(await fs.readFile(input, 'utf8')));
const proposals = JSON.parse(await fs.readFile(proposalsPath, 'utf8'));
const { joints, hands, head } = await previewRig(clip);
const sides = ['left', 'right'];
const point = node => node.getWorldPosition(new Vector3());
const rigName = side => side === 'left' ? 'L' : 'R';
const screen = xy => new Vector2(xy[0],xy[1]+shoulderHeight-viewHeight);
const rigDepth = { eye:.155, jaw:.128, cheek:.138, mouth_corner:.149, chin:.125 };
const byFrame = new Map();
for (const proposal of proposals) {
  const list = byFrame.get(proposal.frame) ?? [];
  list.push(proposal);
  byFrame.set(proposal.frame, list);
}
const repairs = [];
const originals = new Map();
for (const [index, entries] of byFrame) {
  const original = clip.frames[index];
  const { pitch=0, yaw=0, roll=0 } = original.head ?? {};
  head.rotation.set(pitch,yaw,roll,'ZXY');
  applyLandmarkPose(joints,hands,original);
  const frame = structuredClone(original);
  const edited = [];
  function bake(side, delta, elbowGuide) {
    const i = sides.indexOf(side), name = rigName(side), sign = i ? -1 : 1;
    const shoulder = point(joints.get(name+'_Shoulder'));
    const wrist = point(joints.get(name+'_Wrist')).add(delta);
    setWristPosition(joints,name,sign,wrist,elbowGuide);
    const origin = new Vector3(...frame.pose[i]);
    frame.pose[i+2] = point(joints.get(name+'_Elbow')).sub(shoulder).add(origin).toArray();
    frame.pose[i+4] = point(joints.get(name+'_Wrist')).sub(shoulder).add(origin).toArray();
    if (frame.imageFit) {
      delete frame.imageFit.hands;
      for (const field of ['wrists','elbows','eyes']) delete frame.imageFit[field]?.[side];
    }
  }
  function applyRoute(side, route, weight, landmark, destination, depth) {
    const name = rigName(side);
    const wrist = joints.get(name+'_Wrist'), elbow = joints.get(name+'_Elbow');
    const wristPoint = point(wrist);
    const wristTarget = route ? screen(route[0]) : null;
    const elbowTarget = route ? screen(route[1]) : null;
    const wristDelta = wristTarget?.clone().sub(projectImage(wristPoint));
    const landmarkDelta = destination?.clone().sub(projectImage(point(landmark)));
    const move = landmarkDelta && wristDelta ? landmarkDelta.clone().lerp(wristDelta,depth === undefined ? .16 : .34)
      : landmarkDelta ?? wristDelta;
    if (!move || move.length()>.42) return;
    const score = () => (destination ? projectImage(point(landmark)).distanceTo(destination) : 0)
      + (wristTarget ? .60*projectImage(point(wrist)).distanceTo(wristTarget) : 0)
      + (elbowTarget ? .28*projectImage(point(elbow)).distanceTo(elbowTarget) : 0);
    const before = score();
    if (before<.018) return;
    move.clampLength(0,.19).multiplyScalar(weight*(viewDistance-wristPoint.z)/viewDistance);
    const depthMove = depth === undefined ? 0 : Math.max(-.15,Math.min(.15,depth-point(landmark).z))*weight;
    bake(side,new Vector3(move.x,move.y,depthMove),route && [...route[1],weight]);
    return {before,score};
  }
  const faces = entries.filter(entry => entry.rule === 'face' && frame[entry.side]);
  if (faces.length) {
    for (const entry of faces) {
      const {side,region,tip,face_xy,weight,route} = entry;
      const depth = rigDepth[region.replace(/^(left|right)_/,'')];
      const marker = hands[sides.indexOf(side)].landmarkBones[tip];
      const goal = head.localToWorld(new Vector3(face_xy[0],.113+face_xy[1],depth));
      const result = applyRoute(side,route,weight,marker,projectImage(goal),goal.z);
      if (result) edited.push({rule:'face',side,region,tip,goal:goal.toArray(),...result});
    }
  } else {
    const entry = entries.find(item => item.rule === 'contact');
    if (entry && frame.left && frame.right) {
      const deltas = sides.map((side,i) => {
        const node = hands[i].landmarkBones[entry[side]];
        const current = projectImage(point(node));
        return {side,node,desired:screen(entry['source_'+side]),current};
      });
      const [left,right] = deltas;
      const beforeGap = left.current.distanceTo(right.current);
      const sourceGap = left.desired.distanceTo(right.desired);
      // Preserve the direction of the source gap. Projected overlap alone supplies no depth constraint.
      if (sourceGap < .015) {
        const separation = left.desired.clone().sub(right.desired);
        if (separation.length() < .001) separation.copy(left.current).sub(right.current);
        if (separation.length() > .001) {
          separation.setLength((.015-sourceGap)/2);
          left.desired.add(separation);
          right.desired.sub(separation);
        }
      }
      const meetingPoint = left.desired.clone().add(right.desired).multiplyScalar(.5);
      const midpointError = () => projectImage(point(left.node)).add(projectImage(point(right.node)))
        .multiplyScalar(.5).distanceTo(meetingPoint);
      const beforeMidpoint = midpointError();
      const moves = deltas.map(({side,node,desired}) =>
        applyRoute(side,entry.routes[side],entry.weight,node,desired));
      if (moves.some(Boolean)) {
        const evaluated = moves.filter(Boolean);
        edited.push({rule:'contact',before:evaluated.reduce((s,m)=>s+m.before,0),before_gap:beforeGap,
          meeting_point:meetingPoint.toArray(),before_midpoint:beforeMidpoint,midpointError,
          score:()=>evaluated.reduce((s,m)=>s+m.score(),0),
          gap:()=>projectImage(point(left.node)).distanceTo(projectImage(point(right.node)))});
      }
    }
  }
  for (const entry of entries.filter(e=>e.rule==='route' && frame[e.side])) {
    if (edited.some(e=>e.rule==='contact' || e.side===entry.side)) continue;
    const result=applyRoute(entry.side,entry.route,entry.weight);
    if (result) edited.push({rule:'route',side:entry.side,...result});
  }
  if (!edited.length) continue;
  applyLandmarkPose(joints,hands,frame);
  for (const change of edited) {
    change.after=change.score();
    if (change.rule==='contact') {
      change.after_gap=change.gap();
      change.after_midpoint=change.midpointError();
    }
  }
  if (edited.every(change=>change.before-change.after>.007 &&
      (change.rule!=='contact' || (change.after_gap>=.008 || change.before_gap<=change.after_gap) &&
        change.after_midpoint<=change.before_midpoint+.012))) {
    originals.set(index,original);
    clip.frames[index]=frame;
    repairs.push(...edited.map(change=>({frame:index,...change})));
  }
}
const rejected = new Set();
for (const index of originals.keys()) {
  if (originals.has(index-1) || originals.has(index+1)) continue;
  // A one-frame placement correction can create a flash even when it improves the spatial error.
  rejected.add(index);
  clip.frames[index] = originals.get(index);
}
await fs.writeFile(output, JSON.stringify(validateLandmarks(clip)));
await fs.writeFile(report, JSON.stringify(repairs.filter(change=>!rejected.has(change.frame))));
