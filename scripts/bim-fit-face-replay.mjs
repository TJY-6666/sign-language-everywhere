import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input, measurements, output, report, mode] = process.argv.slice(2);
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const motion = await readFile(input);
const clip = validateLandmarks(JSON.parse(motion));
const measured = await read(measurements);
if (measured.motion_sha256 !== createHash('sha256').update(motion).digest('hex')) {
  throw new Error('Face replay measurements do not match the motion.');
}
const rig = await previewRig(clip);
const limbs = ['L', 'R'].map(name => ['Shoulder', 'Elbow', 'Wrist'].map(part => rig.joints.get(name+'_'+part)));
const names = ['L', 'R'];
const dense = { samplesPerFrame: 8, meshStride: 1 };
const gapFrames = new Set(measured.frames.filter(row=>row.handGap).map(row=>row.index));
const wristDepth = mode === 'wrist-depth';
const samples = sides.map((_, n) => measured.frames.flatMap(row => {
  const hand = row.hands[n];
  if (wristDepth) {
    if (hand?.shape === undefined) return [];
    return [{index:row.index, shift:hand.wristResidual.map(value=>-value), face:Boolean(hand.face)}];
  }
  if (mode === 'near-hand') {
    const gap=row.handGap;
    if(!gap)return [];
    const excess=Math.max(0,gap.rendered-gap.source-.024);
    return [{index:row.index,distance:gap.rendered-gap.source,
      shift:gap.direction.map(value=>value*Math.min(.056,excess/2)*(n?-1:1))}];
  }
  if (mode === 'eye-wrist') {
    if (hand?.shape === undefined || !measured.eyeCupFrames.some(([first,last]) =>
      row.index >= first-8 && row.index <= last+8 && (row.index < first || row.index > last))) return [];
    return [{index:row.index, distance:hand.wrist, shift:hand.wristResidual.map(value=>-value)}];
  }
  if (mode === 'face-pair') {
    if (!row.handGap || row.handGap.source>.033 || row.handGap.rendered>.045) return [];
    const face = row.hands.flatMap(h=>h?.face ? [h.face] : []).sort((a,b)=>b.distance-a.distance)[0];
    return face && face.distance<.18 ? [{index:row.index,...face}] : [];
  }
  const face = hand?.face;
  return face && face.distance <= .25 ? [{ index: row.index, ...face }] : [];
}));

function wristCorrections(records) {
  const byFrame = new Map(records.map(row=>[row.index,row]));
  const result = new Map();
  for (const row of records) {
    const shift = new Vector2();
    let count = 0, total = 0;
    for (let i=row.index-3; i<=row.index+3; i++) {
      const neighbor = byFrame.get(i);
      if (!neighbor) continue;
      const weight = 4-Math.abs(i-row.index);
      shift.addScaledVector(new Vector2(...neighbor.shift),weight);
      count++;
      total += weight;
    }
    if (count<3) continue;
    shift.divideScalar(total).lerp(new Vector2(...row.shift),.58).clampLength(0,.39);
    if (shift.length()>=.050) result.set(row.index,{shift,face:row.face});
  }
  return result;
}

function corrections(records, gradual) {
  const edits = new Map();
  const threshold=mode==='near-hand'?.049:.075;
  const misses = row => row.distance > (row.limit ?? threshold);
  if (!records.some((row, i) => misses(row) && records.slice(Math.max(0,i-2),i+3)
    .filter(other => Math.abs(other.index-row.index)<=2 && misses(other)).length>=3)) return edits;
  for (let i=0; i<clip.frames.length; i++) {
    if(mode==='near-hand'&&!gapFrames.has(i))continue;
    const radius=mode==='near-hand'?(gradual?3:2):gradual?6:4;
    const neighbors = records.filter(row => Math.abs(i-row.index) <= radius);
    if (neighbors.length < (gradual?2:3)) continue;
    if (mode==='near-hand'&&!neighbors.some(misses))continue;
    const direct = neighbors.find(row => row.index === i);
    const gap=Math.min(...neighbors.map(row=>Math.abs(i-row.index)));
    const spanDistance=mode==='eye-wrist' ? Math.min(...measured.eyeCupFrames.map(([a,b]) =>
      i<a ? a-i : i>b ? i-b : 0)) : 3;
    const phaseWeight=mode!=='eye-wrist' ? 1 : spanDistance ? Math.min(1,spanDistance/2) : .17;
    const tapered = (gradual ? (1-gap/(radius+1))**2 : Math.min(1, neighbors.length/6))*phaseWeight;
    const shift = new Vector2();
    let total = 0;
    for (const row of neighbors) {
      const weight = radius+1 - Math.abs(row.index-i);
      shift.addScaledVector(new Vector2(...row.shift), weight);
      total += weight;
    }
    shift.divideScalar(total);
    if (direct) shift.lerp(new Vector2(...direct.shift), .24);
    edits.set(i, shift.clampLength(0,.176).multiplyScalar(tapered));
  }
  return edits;
}

const plans = wristDepth ? [samples.map(wristCorrections)] :
  [samples.map(rows=>corrections(rows,false)),samples.map(rows=>corrections(rows,true))];
const candidates = [];
let pending;
const trials = wristDepth ? [[.76,.30,false],[.92,.35,false],[.64,.26,false]] :
  mode === 'face-pair' ? [[.57,0,false],[.63,0,true],[.48,0,true]] :
  [[.92,0,false],[.92,0,true],[.76,0,true],[.92,.03,true],[.68,.03,true],[.53,.017,true]];
for (const [strength, forward, gradual] of trials) {
  const paths=plans[Number(gradual)];
  const frames = clip.frames.map((initial, i) => {
    if (initial.contact || initial.approach || initial.cheekContact || initial.imageFit?.hands) return initial;
    if (!paths.some(path => path.has(i))) return initial;
    const frame = structuredClone(initial);
    pose(rig, initial);
    for (const [n, side] of sides.entries()) {
      const edit = paths[n].get(i);
      if (!edit || !initial[side] || (initial[side+'TrackingWeight'] ?? 1) < (wristDepth ? .85 : .9) ||
          initial.imageFit?.eyes?.[side]) continue;
      const shift = wristDepth ? edit.shift : edit;
      const [shoulder, elbow, wrist] = limbs[n];
      const oldWrist = world(wrist);
      if (mode === 'face-guide') {
        // Keep the existing rig solution and let its interpolated wrist guide apply the correction.
        const prior = initial.imageFit?.wrists?.[side];
        const goal = prior ? new Vector2(prior[0], prior[1]) : projectImage(oldWrist);
        if (!prior) goal.y += viewHeight - shoulderHeight;
        const offset = shift.clone().multiplyScalar(strength);
        goal.add(offset);
        if (Math.abs(goal.x) > .8 || Math.abs(goal.y) > .61) continue;
        const weight = Math.min(1, (prior?.[2] ?? 0) + offset.length() / .045);
        frame.imageFit ??= {};
        frame.imageFit.wrists ??= {};
        frame.imageFit.wrists[side] = [goal.x, goal.y, weight];
        continue;
      }
      const currentHand = rig.hands[n].landmarkBones.map(world);
      if (wristDepth) {
        const projected = projectImage(oldWrist).addScaledVector(shift,strength);
        const across = (n?-1:1)*projected.x<.14 && projected.y<.04;
        const minimum = edit.face ? .24 : across ? forward : Math.min(.28,forward);
        const depth = Math.min(.48,Math.max(oldWrist.z,minimum));
        const scale = (viewDistance-depth)/viewDistance;
        const destination = new Vector3(projected.x*scale,viewHeight+projected.y*scale,depth);
        const hint = projectImage(world(elbow));
        setWristPosition(rig.joints,names[n],n?-1:1,destination,[hint.x,hint.y+viewHeight-shoulderHeight,.94],true);
      } else {
        const scale = (viewDistance-oldWrist.z)/viewDistance;
        const destination = oldWrist.clone().add(new Vector3(shift.x*scale,shift.y*scale,forward*shift.length()/.18)
          .multiplyScalar(strength));
        setWristPosition(rig.joints,names[n],n?-1:1,destination);
      }
      const base = world(shoulder).sub(new Vector3(...frame.pose[n]));
      const newWrist = world(wrist).sub(base);
      frame.pose[n+2] = world(elbow).sub(base).toArray();
      frame.pose[n+4] = newWrist.toArray();
      frame[side] = currentHand.map(point=>point.sub(oldWrist).add(newWrist).toArray());
      delete frame[side+'TrackingWeight'];
      for (const constraint of ['wrists','elbows','palms']) delete frame.imageFit?.[constraint]?.[side];
    }
    return frame;
  });
  if (frames.every((frame,i) => frame === clip.frames[i])) break;
  const candidate = { ...clip, frames };
  const physics = await auditPhysics(candidate,rig,dense);
  candidates.push({strength,forward,gradual,physics});
  if (physics.passed) {
    await writeFile(output,JSON.stringify(candidate));
    pending = undefined;
    break;
  }
  if (['face-guide','face','face-pair','wrist-depth'].includes(mode) &&
      physics.checks.every(issue=>issue.issue==='continuity'&&issue.worst<(wristDepth ? 1.55 : 1.3))) {
    const count = physics.checks.reduce((sum,issue)=>sum+issue.samples,0);
    const score = physics.checks.reduce((sum,issue)=>sum+issue.samples*issue.worst,0);
    if (count <= (wristDepth ? 32 : 12) && (!pending || score < pending.score)) pending = {candidate,score};
    if (wristDepth && pending) break;
  }
}
if (pending) await writeFile(output,JSON.stringify(pending.candidate));
await writeFile(report,JSON.stringify({candidates,needsContinuity:Boolean(pending)}, null,2));
