import { readFile, writeFile } from 'node:fs/promises';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { blendBone } from './join-bim-clips.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input, output, report] = process.argv.slice(2);
const clip=validateLandmarks(JSON.parse(await readFile(input,'utf8')));
const rig=await previewRig(clip);
const dense={samplesPerFrame:8,meshStride:1};
const before=await auditPhysics(clip,rig,dense);
const arms=['L','R'].map(name=>['Shoulder','Elbow','Wrist'].map(part=>rig.joints.get(name+'_'+part)));
const score=physics=>physics.checks.reduce((sum,item)=>sum+item.samples,0);
const hard=physics=>physics.checks.some(item=>item.issue!=='continuity');
const landmarks = n => rig.hands[n].landmarkBones.map(world);

const spans=[new Map(),new Map()];
const localized = score(before) <= 48 || before.checks.every(item =>
  item.samples <= 48 && item.ranges.every(([start,end]) => end-start < 16));
if (!hard(before)&&localized&&!clip.frames.some(frame=>frame.contact||frame.approach||frame.cheekContact)) {
  for (const issue of before.checks) for (const [start,end] of issue.ranges) {
    const n=sides.indexOf(issue.side);
    const first=Math.max(0,Math.floor((start-1)/8)), last=Math.min(clip.frames.length-1,Math.ceil(end/8));
    for(let i=Math.max(0,first-3);i<=Math.min(clip.frames.length-1,last+3);i++){
      const distance=Math.max(0,first-i,i-last);
      spans[n].set(i,Math.max(spans[n].get(i)??0,1-distance/4));
    }
  }
}

const states=clip.frames.map(frame=>{
  pose(rig,frame);
  return sides.map((_,n)=>{
    const [shoulder,elbow,wrist]=arms[n].map(world);
    return {wrist,bones:[elbow.sub(shoulder),wrist.clone().sub(world(arms[n][1]))],points:landmarks(n)};
  });
});
const trials=[];
let best={clip,physics:before,changed:[]};
const highest=result=>Math.max(0,...result.checks.map(item=>item.worst));
const presets=spans.some(span=>span.size)?[[0,1],[.37,1],[.62,1],[.56,2],[.75,2],[.71,3]]:[];
for(const [strength,radius] of presets){
  const changed=[];
  const frames=clip.frames.map((initial,i)=>{
    const amount=Math.max(...spans.map(span=>span.get(i)??0))*strength;
    if(!amount&&!initial.imageFit)return initial;
    const frame=structuredClone(initial);
    delete frame.imageFit;
    const reference=states[i];
    for (const [n,side] of sides.entries()) {
      const state=reference[n];
      const newAnchor=new Vector3(...frame.pose[n]);
      const weight=strength*(spans[n].get(i)??0);
      for(let segment=0;segment<2;segment++){
        const average=new Vector3();
        for(let j=Math.max(0,i-radius);j<=Math.min(states.length-1,i+radius);j++){
          average.addScaledVector(states[j][n].bones[segment],radius+1-Math.abs(i-j));
        }
        const original=state.bones[segment];
        newAnchor.add(average.lengthSq()>1e-9?blendBone(original,average.setLength(original.length()),weight):original);
        frame.pose[n+2+segment*2]=newAnchor.toArray();
      }
      // In a tracking gap, interpolate from the rendered rest pose instead of switching to it at the boundary.
      if(frame[side] || weight > 0){
        frame[side]=state.points.map(point=>point.clone().sub(state.wrist).add(newAnchor).toArray());
        delete frame[side+'TrackingWeight'];
      }
    }
    pose(rig,frame);
    if(sides.some((_,n)=>landmarks(n).some((point,j)=>projectImage(point)
      .distanceTo(projectImage(reference[n].points[j]))>.012+.067*amount))) return initial;
    changed.push(i);
    return frame;
  });
  if(!changed.length)continue;
  const candidate={...clip,frames};
  const physics=await auditPhysics(candidate,rig,dense);
  trials.push({strength,radius,physics});
  if(!hard(physics)&&score(physics)<score(best.physics)&&highest(physics)<=highest(before)){
    best={clip:candidate,physics,changed};
    if(physics.passed)break;
  }
}
await writeFile(output,JSON.stringify(best.clip));
await writeFile(report,JSON.stringify({before,after:best.physics,changed:best.changed,trials},null,2));
