import { readFile, writeFile } from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, continuityCost, pose, sides, world } from './check-bim-physics.mjs';
import { measurePosePhysics, physicalIssues } from './bim-pose-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input, evidence, output, mode] = process.argv.slice(2);
const read = async file=>JSON.parse(await readFile(file,'utf8'));
const clip = validateLandmarks(await read(input));
const {rows} = await read(evidence);
if (rows.length !== clip.frames.length) throw new Error('Source and clip frame counts differ');
const rig = await previewRig(clip);
const names = ['L','R'];
const arms = names.map(name=>['Shoulder','Elbow','Wrist'].map(part=>rig.joints.get(`${name}_${part}`)));
const dense = {samplesPerFrame:8,meshStride:1};
const before = await auditPhysics(clip,rig,dense);
const thresholds = [0,.055,.115,.18,.24,.31,.37,.44,.52];
const toVec = p=>new Vector3(...p);
const marked = frame=>frame.contact || frame.approach || frame.cheekContact;
const cameraY = shoulderHeight-viewHeight;
const alignWrist = mode === 'wrist-route';

function observed(row,n) {
  const hand = row?.hands[n];
  if (!row?.body || row.width<36 || !hand?.label_agrees || hand.cost>(hand.supporting_views>=2?.80:.57)) return null;
  const [a,b] = row.body;
  const [x,y] = hand.xy[0];
  return new Vector2((x-(a[0]+b[0])/2)*.45/row.width,((a[1]+b[1])/2-y)*.45/row.width+cameraY);
}

function grade(state) {
  const issues = physicalIssues(state,clip.armScale);
  return 2.8*issues.length + 22*Object.values(state.depth).reduce((sum,depth)=>sum+depth*depth,0);
}

const states = clip.frames.map(frame=>{
  pose(rig,frame);
  return sides.map((side,n)=>{
    const points = rig.hands[n].landmarkBones.map(world);
    const physics = measurePosePhysics(rig,side,18);
    return {points,physics,screen:projectImage(physics.wrist),elbow:projectImage(physics.elbow)};
  });
});

function choices(frame,i,n) {
  const initial = states[i][n];
  const source = observed(rows[i],n);
  const residual = alignWrist && source ? 32*source.distanceToSquared(initial.screen) : 0;
  const base = {...initial.physics,points:initial.points,score:grade(initial.physics)+residual,unchanged:true};
  if (marked(frame)) return [base];
  const result = [base];
  const sign = n?-1:1;
  const target = initial.screen.clone();
  if (source) target.lerp(source,alignWrist ? 1 : .54);
  const elbowGuide = initial.elbow.clone();
  const row = rows[i];
  if (alignWrist && row.width>=36 && row.visibility?.[2+n]>=.82) {
    const [a,b] = row.body, [x,y] = row.body[2+n];
    elbowGuide.set((x-(a[0]+b[0])/2)*.45/row.width,((a[1]+b[1])/2-y)*.45/row.width+cameraY);
    elbowGuide.lerp(initial.elbow,.30);
  }
  const [shoulder,,wrist] = arms[n];
  const depths = [initial.physics.wrist.z,...thresholds];
  const elbowOffsets = [[0,0],[.15,-.065],[.24,-.12],[-.09,.075]];
  if (alignWrist) elbowOffsets.push([.08,.04]);
  for (const depth of depths) {
    const scale = (viewDistance-depth)/viewDistance;
    const goal = new Vector3(target.x*scale,viewHeight+target.y*scale,depth);
    for (const [out,up] of elbowOffsets) {
      pose(rig,frame);
      const hint = [elbowGuide.x+sign*out,elbowGuide.y-cameraY+up,1];
      setWristPosition(rig.joints,names[n],sign,goal,hint,true);
      rig.hands[n].landmarkBones[0].updateWorldMatrix(true,true);
      const p = measurePosePhysics(rig,sides[n],16);
      const targetCost = (alignWrist ? 32 : 7)*projectImage(world(wrist)).distanceToSquared(target);
      const baseCost = .19*p.wrist.distanceToSquared(initial.physics.wrist)
        + (alignWrist ? .75 : .50)*projectImage(p.elbow).distanceToSquared(elbowGuide);
      const physicsCost = grade(p);
      if (targetCost>(alignWrist ? .70 : .18) || physicsCost>3.5 && base.score<2.8) continue;
      const points = initial.points.map(point=>point.clone().sub(initial.physics.wrist).add(p.wrist));
      result.push({...p,shoulder:world(shoulder),points,score:physicsCost+targetCost+baseCost});
    }
  }
  return result;
}

const transition = (a,b)=>{
  const jump = continuityCost(a,b);
  return 3.8*Math.max(0,jump-.76)**2 + .65*a.wrist.distanceToSquared(b.wrist) + .5*a.elbow.distanceToSquared(b.elbow);
};
function follow(n) {
  const candidates = clip.frames.map((frame,i)=>choices(frame,i,n));
  let scores = candidates[0].map(p=>p.score);
  const parents = [];
  for (let i=1;i<candidates.length;i++) {
    const previous = candidates[i-1];
    const back = [];
    scores = candidates[i].map((point,j)=>{
      let best=Infinity;
      for (let k=0;k<previous.length;k++) {
        const cost=scores[k]+transition(previous[k],point);
        if (cost>=best) continue;
        back[j]=k;
        best=cost;
      }
      return best+point.score;
    });
    parents.push(back);
  }
  let last=scores.indexOf(Math.min(...scores));
  return candidates.map((_,i)=>i).reverse().map(i=>{
    const choice=candidates[i][last];
    last=parents[i-1]?.[last];
    return choice;
  }).reverse();
}

const paths=sides.map((_,n)=>follow(n));
const next = {...clip,frames:clip.frames.map((frame,i)=>{
  if (marked(frame) || paths.every(path=>path[i].unchanged)) return frame;
  const copy = structuredClone(frame);
  pose(rig,frame);
  for (const [n,side] of sides.entries()) {
    const p = paths[n][i];
    const origin = (p.shoulder ?? world(arms[n][0])).clone().sub(toVec(frame.pose[n]));
    copy.pose[n+2]=p.elbow.clone().sub(origin).toArray();
    copy.pose[n+4]=p.wrist.clone().sub(origin).toArray();
    copy[side]=p.points.map(point=>point.clone().sub(origin).toArray());
    delete copy[side+'TrackingWeight'];
  }
  delete copy.imageFit;
  return copy;
})};
const after=await auditPhysics(next,rig,dense);
await writeFile(output,JSON.stringify(next));
await writeFile(`${output}.proof`,JSON.stringify({before,after,chosen:paths.map(path=>path.filter(p=>!p.unchanged).length)},null,2));
