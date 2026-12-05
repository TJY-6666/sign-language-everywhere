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
const scale = clip.armScale;
const dense = { samplesPerFrame:8, meshStride:1 };
const before = await auditPhysics(clip,rig,dense);
const original = structuredClone(clip.frames);
const arm = ['L','R'].map(name=>Object.fromEntries(['Shoulder','Elbow','Wrist'].map(part=>[part,rig.joints.get(`${name}_${part}`)])));
const protectedFrame = f => f.contact || f.approach || f.cheekContact || f.imageFit?.hands;

const at = (frames,i) => {
  const n = Math.floor(i), mix = i-n;
  return mix ? blendLandmarks(frames[n],frames[n+1],mix) : frames[n];
};
const depthPoint = (xy,z) => {
  const s = (viewDistance-z)/viewDistance;
  return new Vector3(s*xy.x,viewHeight+s*xy.y,z);
};
const landmarks = (k) => [0,4,8,12,16,20].map(j=>projectImage(world(rig.hands[k].landmarkBones[j])));
const collision = issue => ['torso','oppositeHand','oppositeForearm'].includes(issue);
const collisionOnly = mode === 'collision-only';

function intervals(audit) {
  return sides.flatMap((side,k)=>{
    const ranges = audit.checks.filter(r=>r.side===side && (collisionOnly ? collision(r.issue) : r.issue!=='boneLength'))
      .flatMap(r=>r.ranges.map(([a,b])=>[Math.floor(a/dense.samplesPerFrame),Math.ceil(b/dense.samplesPerFrame)]))
      .sort((a,b)=>a[0]-b[0]);
    const merged = [];
    for (const [a,b] of ranges) {
      const last = merged.at(-1);
      if (last && a<=last.last+5) last.last = Math.max(b,last.last);
      else merged.push({k,first:a,last:b});
    }
    return merged;
  });
}

function rebase(frame,k,xy,z,elbowGuide) {
  pose(rig,frame);
  const name = k ? 'R' : 'L', sign = k ? -1 : 1;
  const goal = depthPoint(xy,z);
  setWristPosition(rig.joints,name,sign,goal,[elbowGuide.x,elbowGuide.y+viewHeight-shoulderHeight,1]);
  const base = world(arm[k].Shoulder).sub(new Vector3(...frame.pose[k]));
  const wrist = world(arm[k].Wrist).sub(base);
  const side = sides[k];
  const updated = structuredClone(frame);
  updated.pose[k+2] = world(arm[k].Elbow).sub(base).toArray();
  updated.pose[k+4] = wrist.toArray();
  if (updated[side]) {
    const shift = wrist.clone().sub(new Vector3(...updated[side][0]));
    updated[side] = updated[side].map(point=>new Vector3(...point).add(shift).toArray());
  }
  for (const key of ['wrists','elbows','eyes']) {
    if (updated.imageFit?.[key]) delete updated.imageFit[key][side];
  }
  return updated;
}

const median = values => [...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
const ease = t => t*t*(3-2*t);

function bakeSoftPair(frame) {
  if (!frame.imageFit?.hands || frame.contact || frame.approach || frame.cheekContact) return frame;
  pose(rig,frame);
  const before=[0,1].map(landmarks);
  const baked=structuredClone(frame);
  for (const [k,side] of sides.entries()) {
    const shift=world(arm[k].Shoulder).sub(new Vector3(...frame.pose[k]));
    baked.pose[k+2]=world(arm[k].Elbow).sub(shift).toArray();
    baked.pose[k+4]=world(arm[k].Wrist).sub(shift).toArray();
    baked[side]=rig.hands[k].landmarkBones.map(bone=>world(bone).sub(shift).toArray());
    delete baked[side+'TrackingWeight'];
  }
  delete baked.imageFit;
  pose(rig,baked);
  const drift=Math.max(...before.flatMap((points,k)=>landmarks(k).map((p,j)=>p.distanceTo(points[j]))));
  return drift<.010 ? baked : frame;
}

function fitSpan({k,first,last}, breadth, rate) {
  const start = Math.max(0,first-breadth), stop = Math.min(clip.frames.length-1,last+breadth);
  const sign = k ? -1 : 1, side = sides[k];
  const existing = clip.frames.slice(start,stop+1);
  const base = existing.map(frame=>{
    pose(rig,frame);
    const wrist = world(arm[k].Wrist), elbow = world(arm[k].Elbow);
    return { wrist, elbow, xy:projectImage(wrist), bend:projectImage(elbow) };
  });
  const screenRef = existing.map((_,j)=>{
    pose(rig,original[start+j]);
    return landmarks(k);
  });
  const pairDepth = rows.slice(first,last+1).flatMap(r=>r.world_z && r.hands.every(h=>h && h.cost<.38)
    ? [r.world_z[5-k]-r.world_z[4+k]] : []);
  const measuredOrdering = pairDepth.length>=3 && Math.abs(median(pairDepth))>.07 ? Math.sign(median(pairDepth)) : 0;
  let best = evaluate(existing), choice = existing;

  function evaluate(frames) {
    const sequence = [clip.frames[start-1], ...frames, clip.frames[stop+1]].filter(Boolean);
    let hits = 0, movement = 0, penalty = 0, order = 0;
    let prev;
    for (let j=0;j<=rate*(sequence.length-1);j++) {
      pose(rig,at(sequence,j/rate));
      const stride = rate===dense.samplesPerFrame ? 2 : 9;
      const m = measurePosePhysics(rig,side,stride);
      const other = measurePosePhysics(rig,sides[1-k],stride);
      for (const p of [m,other]) {
        hits += physicalIssues(p,scale).length;
        penalty += 80*Object.values(p.depth).reduce((sum,d)=>sum+Math.max(0,d-depthLimit*.6)**2,0);
      }
      if (prev) {
        const jump = continuityCost(prev,m,1/rate);
        if (jump>1) hits++;
        penalty += .046*Math.max(0,jump-.58)**2;
      }
      prev = m;
      const index = j/rate-(start>0 ? 1:0);
      if (!Number.isInteger(index) || index<0 || index>=frames.length) continue;
      const current = landmarks(k);
      movement += current.reduce((sum,p,n)=>sum+p.distanceToSquared(screenRef[index][n]),0)/current.length;
      movement += .055*m.wrist.distanceToSquared(base[index].wrist)+.14*projectImage(m.elbow).distanceToSquared(base[index].bend);
      if (measuredOrdering && existing[index][side]) order += Math.max(0,-measuredOrdering*(m.wrist.z-other.wrist.z))**2;
    }
    return { hits, cost: movement+penalty+order*.3 };
  }

  for (const smooth of [false,true]) {
    for (const dz of [-.13,-.09,-.065,-.04,-.02,0,.02,.04,.065,.09,.13]) {
      for (const [dx,ex,ey] of [[0,0,0],[0,.12,0],[0,-.12,0],[.023,.16,-.045],[.045,.20,-.045],[0,.05,.12],[0,-.05,-.12]]) {
        const trial = existing.map((frame,j)=>{
          const index = start+j;
          if (protectedFrame(frame)) return frame;
          const weight = index<first ? ease((index-start)/Math.max(1,first-start))
            : index>last ? ease((stop-index)/Math.max(1,stop-last)) : 1;
          if (!weight) return frame;
          const neighbors = base.slice(Math.max(0,j-3),j+4);
          const depth = smooth ? median(neighbors.map(p=>p.wrist.z)) : base[j].wrist.z;
          const bend = smooth ? new Vector2(median(neighbors.map(p=>p.bend.x)),median(neighbors.map(p=>p.bend.y))) : base[j].bend.clone();
          bend.add(new Vector2(ex*sign,ey));
          bend.lerp(base[j].bend,1-weight);
          const xy = base[j].xy.clone().add(new Vector2(dx*sign*weight,0));
          const z = base[j].wrist.z+(depth+dz-base[j].wrist.z)*weight;
          return rebase(frame,k,xy,z,bend);
        });
        const grade = evaluate(trial);
        if (grade.hits<best.hits || grade.hits===best.hits && grade.cost<best.cost) [best,choice]=[grade,trial];
      }
    }
  }
  clip.frames.splice(start,existing.length,...choice);
}

let after = before;
if (!before.passed) {
  const collisions=new Set(before.checks.filter(check=>collision(check.issue) || !collisionOnly && check.issue==='continuity')
    .flatMap(check=>check.ranges.flatMap(([first,last])=>{
      const a=Math.max(0,Math.floor(first/dense.samplesPerFrame)-2);
      const b=Math.min(clip.frames.length-1,Math.ceil(last/dense.samplesPerFrame)+2);
      return Array.from({length:b-a+1},(_,j)=>a+j);
    })));
  const base=clip.frames;
  clip.frames=base.map((frame,i)=>collisions.has(i)?bakeSoftPair(frame):frame);
  if(clip.frames.some((frame,i)=>frame!==base[i])){
    const gate=await auditPhysics(clip,rig,dense);
    const severity=report=>report.checks.reduce((sum,check)=>sum+check.samples,0);
    if(severity(gate)<=severity(before))after=gate;
    else clip.frames=base;
  }
}
for (let pass=0;pass<3 && !after.passed;pass++) {
  const spans = intervals(after);
  if (!spans.length) break;
  for (const span of spans) fitSpan(span,pass ? 3 : 4, pass ? dense.samplesPerFrame : 2);
  after = await auditPhysics(clip,rig,dense);
  console.log('clearance pass', pass+1, after.checks.map(c=>`${c.side}/${c.issue}:${c.samples}`).join(' '));
}

const adjustedFrames = clip.frames.flatMap((f,i)=>JSON.stringify(original[i])===JSON.stringify(f) ? [] : [i]);
const markerShift = [0,0];
for (const i of adjustedFrames) {
  pose(rig,original[i]);
  const refs = [0,1].map(landmarks);
  pose(rig,clip.frames[i]);
  for (const k of [0,1]) markerShift[k] = Math.max(markerShift[k],...landmarks(k).map((p,j)=>p.distanceTo(refs[k][j])));
}
await fs.writeFile(output,JSON.stringify(validateLandmarks(clip))+'\n');
await fs.writeFile(report,JSON.stringify({ before,after,adjustedFrames,maxMarkerDrift:markerShift,
  samplesPerSecond:clip.fps*dense.samplesPerFrame },null,2)+'\n');
