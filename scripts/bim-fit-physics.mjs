import fs from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { blendLandmarks, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { measurePosePhysics, physicalIssues, depthLimit } from './bim-pose-physics.mjs';
import { auditPhysics, continuityCost, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input, observations, output, report, mode] = process.argv.slice(2);
const read = async file => JSON.parse(await fs.readFile(file,'utf8'));
const clip = validateLandmarks(await read(input));
const { rows } = await read(observations);
if (rows.length !== clip.frames.length) throw new Error('Source and clip frame counts differ');
const rig = await previewRig(clip);
const before = await auditPhysics(clip, rig);
const original = structuredClone(clip.frames);
for (const side of sides) {
  const key = `${side}TrackingWeight`;
  for (const [i, frame] of clip.frames.entries()) {
    if (!frame[side] && (clip.frames[i-1]?.[side] || clip.frames[i+1]?.[side])) frame[key] = 0;
  }
}
const names = ['L','R'];
const nearFrames = new Set(before.checks.flatMap(check => check.ranges.flatMap(([a,b]) =>
  Array.from({ length:Math.ceil(b/4)-Math.floor(a/4)+5 }, (_,i)=>Math.floor(a/4)-2+i))));
const worldAt = (index, part) => world(rig.joints.get(`${names[index]}_${part}`));
const screen = (x,y,z) => {
  const factor = (viewDistance-z)/viewDistance;
  return new Vector3(x*factor,y*factor+viewHeight,z);
};

function sourceWrist(row, index, fallback) {
  const hand = row.hands[index];
  if (!row.body || row.width < 38 || !hand || hand.cost > .48) return fallback;
  const mid = [0,1].map(axis=>(row.body[0][axis]+row.body[1][axis])/2);
  const scale = .45/row.width;
  const [x,y] = hand.xy[0];
  const observed = new Vector2((x-mid[0])*scale,(mid[1]-y)*scale+shoulderHeight-viewHeight);
  // Retain the retargeted framing while using corroborated source motion to avoid dragging a single tip.
  const correction = observed.sub(fallback).clampLength(0,.18);
  return fallback.clone().addScaledVector(correction,.58);
}

function sourceFaceTarget(row, index) {
  const hand = row.hands[index];
  if (!row.face || !hand || hand.cost > .40 || row.width < 38) return null;
  const [a,b,c,d,chin] = row.face;
  const eyes = new Vector2(...a).lerp(new Vector2(...b),.5);
  const mouth = new Vector2(...c).lerp(new Vector2(...d),.5);
  const width = new Vector2(...a).distanceTo(new Vector2(...b));
  if (width<22 || mouth.y-eyes.y<14 || chin[1]-mouth.y<10) return null;
  const reference = [a,b,c,d,chin].map(coords=>new Vector2(...coords));
  const seen = [4,8,12,16,20].map(digit=>{
    const point = new Vector2(...hand.xy[digit]);
    return { digit, point, gap:Math.min(...reference.map(p=>point.distanceTo(p)))/width };
  }).sort((a,b)=>a.gap-b.gap)[0];
  if (seen.gap>.52) return null;
  const front = local=>projectImage(rig.head.localToWorld(new Vector3(...local)));
  const targetEye = front([0,.113,.130]), targetLip = front([0,.025,.123]), targetChin = front([0,-.088,.055]);
  const across = front([-.084,.113,.117]).distanceTo(front([.084,.113,.117]));
  const over = seen.point.y <= mouth.y;
  const y = over ? targetEye.y+(targetLip.y-targetEye.y)*(seen.point.y-eyes.y)/(mouth.y-eyes.y)
    : targetLip.y+(targetChin.y-targetLip.y)*(seen.point.y-mouth.y)/(chin[1]-mouth.y);
  const x = targetEye.x+across*(seen.point.x-eyes.x)/width;
  return { digit:seen.digit, position:new Vector2(x,y) };
}

const targets = original.map((frame,i) => {
  pose(rig,frame);
  return sides.map((side,j)=>{
    const base = measurePosePhysics(rig,side,60);
    const wrist = projectImage(base.wrist);
    return { base, wrist:sourceWrist(rows[i], j, wrist), face:mode==='face' ? sourceFaceTarget(rows[i],j) : null };
  });
});

function penalty(m) {
  const collision = Object.values(m.depth).reduce((sum,depth)=>sum+Math.max(0,depth-depthLimit*.72)**2,0);
  return 44*collision + .015*(Math.max(0,24-m.elbowDegrees)/16)**2
    + .015*(Math.max(0,m.wristDegrees-109)/22)**2;
}

function bake(frame,index) {
  const arm = frame.pose[index];
  const origin = worldAt(index,'Shoulder');
  const rebased = part => worldAt(index,part).sub(origin).add(new Vector3(...arm));
  frame.pose[index+2] = rebased('Elbow').toArray();
  const wrist = rebased('Wrist');
  frame.pose[index+4] = wrist.toArray();
  const side = sides[index];
  if (frame[side]) {
    const offset = wrist.sub(new Vector3(...frame[side][0]));
    frame[side] = frame[side].map(point=>new Vector3(...point).add(offset).toArray());
  }
}

function choose(index, frameIndex, frame, previous, next, active) {
  const side = sides[index], name = names[index];
  const target = targets[frameIndex][index];
  pose(rig,frame);
  const initial = measurePosePhysics(rig,side,24);
  const shift = previous && next ? previous.wrist.clone().lerp(next.wrist,.5) : previous?.wrist;
  const elbow = projectImage(initial.elbow);
  const desired = target.wrist.clone();
  const face = mode === 'face' ? target.face : null;
  const marker = face && rig.hands[index].landmarkBones[face.digit];
  if (marker && frame[side]) {
    const tip = projectImage(world(marker));
    const wristGoal = projectImage(initial.wrist).add(face.position.clone().sub(tip).clampLength(0,.14));
    desired.lerp(wristGoal,.72);
  }
  if (shift) desired.add(projectImage(shift).sub(desired).clampLength(0,.12).multiplyScalar(.42));
  const references = [previous,next].filter(Boolean);
  function quality(m) {
    const speed = references.reduce((sum,ref)=>sum+Math.max(0,continuityCost(ref,m)-.52)**2,0);
    const smooth = references.reduce((sum,ref)=>sum+m.wrist.distanceToSquared(ref.wrist)+m.elbow.distanceToSquared(ref.elbow),0);
    return projectImage(m.wrist).distanceToSquared(desired)
      + .18*projectImage(m.elbow).distanceToSquared(projectImage(target.base.elbow))
      + (marker && frame[side] ? .44*projectImage(world(marker)).distanceToSquared(face.position) : 0)
      + .08*(m.wrist.z-target.base.wrist.z)**2 + .006*speed + .115*smooth + penalty(m);
  }

  if (!active && !physicalIssues(initial,clip.armScale).length && references.every(ref=>continuityCost(ref,initial)<.8)) return initial;
  const trial = structuredClone(frame);
  for (const key of ['eyes','wrists','elbows','palms']) {
    if (trial.imageFit?.[key]) delete trial.imageFit[key][side];
  }
  if (trial.imageFit) delete trial.imageFit.hands;
  const centeredDepth = shift?.z ?? initial.wrist.z;
  const depths = [initial.wrist.z,centeredDepth,.06,.13,.21,.29,.37,.46]
    .map(z=>Math.max(-.09,Math.min(.50,z)));
  // Sample multiple elbow planes and wrist depths at the same projected goal.
  const guides = [elbow, projectImage(target.base.elbow)];
  if (previous) guides.push(projectImage(previous.elbow));
  if (next) guides.push(projectImage(next.elbow));
  const outer = index ? -1 : 1;
  for (const [x,y] of [[.13,-.09],[.26,-.16],[.04,.09]]) guides.push(elbow.clone().add(new Vector2(outer*x,y)));
  let best = quality(initial), bestFrame, bestPose = initial;
  let bestValid = physicalIssues(initial,clip.armScale).length===0;
  for (const z of new Set(depths)) for (const guide of guides) {
    pose(rig,trial);
    const goal = screen(desired.x, desired.y,z);
    setWristPosition(rig.joints,name,outer,goal,[guide.x,guide.y+viewHeight-shoulderHeight,1]);
    const m = measurePosePhysics(rig,side,45);
    const valid = physicalIssues(m,clip.armScale).length===0;
    const grade = quality(m);
    if (bestValid && !valid || bestValid === valid && grade >= best) continue;
    best = grade;
    bestValid = valid;
    bestFrame = structuredClone(trial);
    bake(bestFrame,index);
    bestPose = m;
  }
  if (bestFrame) Object.assign(frame,bestFrame);
  return bestPose;
}

const changes = new Set();
for (let pass=0; pass<3; pass++) {
  const forward = pass !== 1;
  const neighbors = [undefined,undefined];
  for (let t=0; t<clip.frames.length; t++) {
    const i = forward ? t : clip.frames.length-1-t;
    const j = i+(forward?1:-1);
    const frame = clip.frames[i];
    if (frame.contact || frame.approach || frame.cheekContact) {
      pose(rig,frame);
      for (const [k,side] of sides.entries()) neighbors[k] = measurePosePhysics(rig,side,45);
      continue;
    }
    const protectedPair = Boolean(frame.imageFit?.hands);
    if (clip.frames[j]) pose(rig,clip.frames[j]);
    const next = clip.frames[j] ? sides.map(side=>measurePosePhysics(rig,side,45)) : [];
    const active = nearFrames.has(i);
    const starting = JSON.stringify(frame);
    for (const k of pass%2 ? [1,0] : [0,1]) {
      if (protectedPair) {
        pose(rig,frame);
        const present = measurePosePhysics(rig,sides[k],45);
        // Do not move a previously aligned hand pair for a small numerical overlap.
        if (Math.max(present.depth.head,present.depth.neck,present.depth.torso) < .030) {
          neighbors[k] = present;
          continue;
        }
      }
      neighbors[k] = choose(k,i,frame,neighbors[k],next[k],active);
    }
    if (starting !== JSON.stringify(frame)) changes.add(i);
  }
}

function intervalCost(a,b,k) {
  const side = sides[k];
  let cost = 0;
  let last;
  for (let sample=0;sample<=4;sample++) {
    pose(rig,sample===0 ? a : sample===4 ? b : blendLandmarks(a,b,sample/4));
    const m = measurePosePhysics(rig,side,20);
    const collisions = physicalIssues(m,clip.armScale).length;
    cost += penalty(m)+.14*collisions;
    if (last) cost += .023*Math.max(0,continuityCost(last,m,.25)-.64)**2;
    last = m;
  }
  return cost;
}

function smoothFrame(i,k) {
  const frames = clip.frames;
  if (i<1 || i>=frames.length-1) return;
  const side = sides[k], frame = frames[i], a = frames[i-1], b = frames[i+1];
  if ([frame,a,b].some(f=>f.contact || f.approach || f.cheekContact || f.imageFit?.hands)) return;
  const mid = blendLandmarks(a,b,.5);
  const goal = (candidate)=>intervalCost(a,candidate,k)+intervalCost(candidate,b,k);
  let best = goal(frame), chosen;
  for (const weight of [.35,.62,.88]) {
    const trial = structuredClone(frame);
    const interpolated = blendLandmarks(frame,mid,weight);
    for (const j of [k+2,k+4]) trial.pose[j] = interpolated.pose[j];
    if (a[side] && b[side] && frame[side]) trial[side] = interpolated[side];
    for (const field of ['eyes','wrists','elbows','palms']) {
      if (trial.imageFit?.[field]) delete trial.imageFit[field][side];
    }
    pose(rig,trial);
    bake(trial,k);
    const score = goal(trial)+.0018*weight*weight;
    if (score < best) [best,chosen] = [score,trial];
  }
  if (chosen) { frames[i] = chosen; changes.add(i); }
}

let after = await auditPhysics(clip, rig);
function bakePair(i) {
  const frame = clip.frames[i];
  if (!frame?.imageFit?.hands || !frame.left || !frame.right || frame.contact || frame.approach || frame.cheekContact) return;
  pose(rig,frame);
  // Keep the paired pose at the keyframe and remove the extra solve that can switch off between frames.
  for (const k of [0,1]) bake(frame,k);
  for (const field of ['wrists','elbows','hands']) delete frame.imageFit[field];
  changes.add(i);
}

const unstable = after.checks.filter(check=>check.issue==='continuity');
for (const check of unstable) for (const [start,stop] of check.ranges) {
  for (let i=Math.floor(start/4)-1;i<=Math.ceil(stop/4)+1;i++) bakePair(i);
}
if (unstable.length) after = await auditPhysics(clip, rig);
for (let pass=0;pass<3;pass++) {
  const points = new Set();
  for (const check of after.checks) for (const [start,stop] of check.ranges) {
    if (stop-start>24 || check.issue==='boneLength') continue;
    for (let i=Math.floor(start/4)-1;i<=Math.ceil(stop/4)+1;i++) points.add(`${i}:${check.side}`);
  }
  if (!points.size) break;
  for (const point of points) {
    const [i,side] = point.split(':');
    smoothFrame(+i,sides.indexOf(side));
  }
  after = await auditPhysics(clip, rig);
}
clip.reviewStatus = 'local_physics_candidate';
let faceCount = 0, faceError = 0;
for (const [i,frame] of clip.frames.entries()) {
  pose(rig,frame);
  for (const [k,side] of sides.entries()) {
    const face = sourceFaceTarget(rows[i],k);
    if (!face || !frame[side]) continue;
    faceError += projectImage(world(rig.hands[k].landmarkBones[face.digit])).distanceTo(face.position);
    faceCount++;
  }
}
await fs.writeFile(output,JSON.stringify(clip)+'\n');
await fs.writeFile(report,JSON.stringify({ before, after, faceError:faceCount ? faceError/faceCount : null,
  adjustedFrames:[...changes].sort((a,b)=>a-b) },null,2)+'\n');
