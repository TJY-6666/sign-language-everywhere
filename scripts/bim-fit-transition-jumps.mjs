import { readFile, writeFile } from 'node:fs/promises';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewHeight } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';

const [input, observations, output, report] = process.argv.slice(2);
let clip = validateLandmarks(JSON.parse(await readFile(input,'utf8')));
const source = JSON.parse(await readFile(observations,'utf8'));
const blocked = new Set(source.protected ?? []);
if(source.rows && source.rows.length!==clip.frames.length)throw new Error('Mismatched original and motion');
const rig = await previewRig(clip);
const dense = {samplesPerFrame:8,meshStride:1};
const names = ['L','R'];
const vector = a => new Vector3(...a);
const penalty = result => result.checks.reduce((sum,r)=>sum+(r.issue==='continuity'?
  r.samples+5*(r.worst-1)**2:8*r.samples),0);
const protectedPose = f=>f.contact||f.approach||f.cheekContact||f.imageFit?.hands;
const before = await auditPhysics(clip,rig,dense), patches=[];
let after=before;
const skipped=new Set();
for(let round=0;round<9&&!after.passed;round++){
  const jump=after.checks.filter(r=>r.issue==='continuity'&&!skipped.has(r.side+':'+r.worstAtSeconds))
    .sort((a,b)=>b.worst-a.worst)[0];
  if(!jump)break;
  const n=sides.indexOf(jump.side), side=jump.side;
  const joint = key=>world(rig.joints.get(names[n]+'_'+key));
  const index=Math.round(jump.worstAtSeconds*clip.fps);
  const poses=clip.frames.map(frame=>{
    pose(rig,frame);
    const shoulder=joint('Shoulder'), elbow=joint('Elbow'), wrist=joint('Wrist');
    return [elbow.clone().sub(shoulder),wrist.sub(elbow)];
  });
  let best=null;
  const drift=(frame,i)=>{
    const row=source.rows?.[i];
    const hand=row?.hands?.[n];
    if(!hand || hand.cost>.53 || row.width<35 || !row.body)return null;
    const [x,y]=hand.xy[0], [a,b]=row.body;
    const target=vector([(x-(a[0]+b[0])/2)*.45/row.width,
      ((a[1]+b[1])/2-y)*.45/row.width+shoulderHeight-viewHeight,0]);
    pose(rig,frame);
    const actual=projectImage(joint('Wrist'));
    return actual.distanceTo(target);
  };
  for(const [left,right,amount,edge] of [[1,2,.68,2],[2,2,1,2],[2,3,1,2],[3,3,.85,2],[3,3,1,2],
    [4,4,1,2],[5,5,1,2],[2,3,1,1],[3,2,1,1],[4,5,1,1],[5,4,1,1],[6,6,1,1]]){
    const start=Math.max(0,index-left),end=Math.min(clip.frames.length-1,index+right);
    if(clip.frames.slice(start,end+1).some((frame,i)=>blocked.has(start+i)||protectedPose(frame)))continue;
    const candidate={...clip,frames:clip.frames.slice()};
    let excess=0;
    for(let i=start+1;i<end;i++){
      const frame=structuredClone(clip.frames[i]);
      const ratio=(i-start)/(end-start);
      const weight=amount*Math.min(1,(i-start)/edge,(end-i)/edge);
      const anchor=vector(frame.pose[n]);
      for(const [j,k] of [n+2,n+4].entries()){
        const target=blendBone(poses[start][j],poses[end][j],ratio);
        anchor.add(blendBone(poses[i][j],target,weight));
        frame.pose[k]=anchor.toArray();
      }
      if(frame[side]){
        const delta=anchor.clone().sub(vector(frame[side][0]));
        frame[side]=frame[side].map(p=>vector(p).add(delta).toArray());
      }
      for(const field of ['wrists','elbows','eyes','palms'])delete frame.imageFit?.[field]?.[side];
      const earlier=drift(clip.frames[i],i);
      if(earlier!==null)excess=Math.max(excess,drift(frame,i)-earlier);
      candidate.frames[i]=frame;
    }
    if(excess>.075)continue;
    const audited=await auditPhysics(candidate,rig,dense);
    if(penalty(audited)<penalty(best?.audited??after))best={candidate,audited,side,start,end,amount,sourceDrift:excess};
    if(best?.audited.passed)break;
  }
  if(best){
    const {candidate,audited,...patch}=best;
    clip=candidate;
    after=audited;
    patches.push(patch);
  }else skipped.add(jump.side+':'+jump.worstAtSeconds);
}
await writeFile(output,JSON.stringify(clip));
await writeFile(report,JSON.stringify({before,after,patches},null,2));
