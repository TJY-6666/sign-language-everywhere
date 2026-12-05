import { readFile, writeFile } from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, viewDistance } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { chainDirections, setFinger } from './bim-fit-paired-hands.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input,evidence,folder]=process.argv.slice(2);
const read=async path=>JSON.parse(await readFile(path,'utf8'));
const initial=validateLandmarks(await read(input));
const {rows}=await read(evidence);
const rig=await previewRig(initial);
const palm=[0,5,9,13,17], fingers=[1,5,9,13,17];
const center=points=>palm.reduce((sum,j)=>sum.add(points[j]),new Vector2()).divideScalar(palm.length);
const width=points=>Math.max(points[5].distanceTo(points[17]),points[0].distanceTo(points[9]));
const source=rows.map(row=>row.hands.map((hand,n)=>{
  if(!row.body||row.width<34||!hand?.label_agrees||hand.cost>(hand.supporting_views>=2?.8:.58))return null;
  const project=([x,y])=>new Vector2(x,-y).multiplyScalar(.45/row.width);
  const points=hand.xy.map(project);
  const scale=width(points), origin=center(points);
  if(scale<.024||points[0].distanceTo(project(row.body[n+4]))>.11)return null;
  return fingers.map(base=>points[base+3].clone().sub(origin).divideScalar(scale));
}));
const guidance=source.map((row,i)=>row.map((visible,n)=>visible?.map((tip,f)=>{
  const close=source.slice(Math.max(0,i-3),i+4).flatMap(entry=>
    entry[n]&&entry[n][f].distanceTo(tip)<.64?[entry[n][f]]:[]);
  if(close.length<3)return null;
  return {point:close.reduce((sum,p)=>sum.add(p),tip.clone().multiplyScalar(2)).divideScalar(close.length+2),
     weight:Math.min(1,close.length/4)};
})));
function fit(clip,strength){
  return {...clip,frames:clip.frames.map((frame,i)=>{
    if(!guidance[i].some(Boolean)||frame.contact||frame.approach||frame.cheekContact||frame.imageFit?.hands)return frame;
    pose(rig,frame);
    const edited=structuredClone(frame);
    for(const [n,side] of sides.entries()){
      const targets=guidance[i][n];
      if(!targets||!frame[side]||frame.imageFit?.eyes?.[side]||(frame[side+'TrackingWeight']??1)<.75)continue;
      const points=rig.hands[n].landmarkBones.map(world);
      const pixels=points.map(projectImage);
      const scale=width(pixels), anchor=center(pixels);
      if(scale<.024)continue;
      const updated=points.map(p=>p.clone());
      let changed=false;
      for(const [f,base] of fingers.entries()){
        const target=targets[f], tip=base+3;
        if(!target)continue;
        const delta=anchor.clone().addScaledVector(target.point,scale).sub(pixels[tip]);
        if(delta.length()<.009)continue;
        delta.clampLength(0,.070);
        const depth=(viewDistance-points[tip].z)/viewDistance;
        const end=points[tip].clone().add(new Vector3(delta.x,delta.y,0).multiplyScalar(depth));
        const rest=updated.slice(base,tip+1);
        setFinger(updated,base,chainDirections(rest.map(p=>p.clone()),rest,end),strength*target.weight);
        changed=true;
      }
      if(!changed)continue;
      const wrist=new Vector3(...frame[side][0]);
      edited[side]=updated.map(p=>p.sub(points[0]).add(wrist).toArray());
      delete edited.imageFit?.palms?.[side];
    }
    return edited;
  })};
}
const reports=[];
for(const strength of [1,.84,.68]){
 let clip=initial;
 for(let iteration=1;iteration<=2;iteration++){
   clip=fit(clip,strength);
   const physics=await auditPhysics(clip,rig,{samplesPerFrame:8,meshStride:1});
   reports.push({strength,iteration,physics});
   if(!physics.passed)break;
   await writeFile(folder+'/fit-'+strength+'-'+iteration+'.json',JSON.stringify(clip));
 }
}
await writeFile(folder+'/proof.json',JSON.stringify(reports,null,2));
