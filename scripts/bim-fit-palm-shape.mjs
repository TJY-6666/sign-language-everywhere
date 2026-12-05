import { readFile, writeFile } from 'node:fs/promises';
import { Quaternion, Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';
import { setFinger, chainDirections } from './bim-fit-paired-hands.mjs';

const [input, observations, output] = process.argv.slice(2);
const load = async path => JSON.parse(await readFile(path,'utf8'));
const clip = validateLandmarks(await load(input));
const {rows} = await load(observations);
if (rows.length!==clip.frames.length) throw new Error('Source and motion have different lengths');
const rig=await previewRig(clip);
const palm=[0,5,9,13,17], fingers=[1,5,9,13,17], tips=[4,8,12,16,20];
const parents=[0,1,2,3,0,5,6,7,0,9,10,11,0,13,14,15,0,17,18,19];
const axes=[[1,0,0],[0,1,0],[0,0,1]].map(p=>new Vector3(...p));
const center=p=>palm.reduce((sum,j)=>sum.add(p[j]),new Vector2()).divideScalar(palm.length);
const width=p=>Math.max(.022,p[5].distanceTo(p[17]),p[0].distanceTo(p[9]));
const normalized=p=>{const c=center(p),w=width(p);return p.map(pt=>pt.clone().sub(c).divideScalar(w));};
const distance=(first,second,ids)=>ids.reduce((sum,i)=>sum+first[i].distanceTo(second[i]),0)/ids.length;
const observed=rows.map(row=>row.hands.map((hand,n)=>{
  if(!row.body || row.width<36 || !hand?.label_agrees || hand.cost>(hand.supporting_views>=2?.8:.57))return null;
  const points=hand.xy.map(([x,y])=>new Vector2(x,-y).multiplyScalar(.45/row.width));
  const [x,y]=row.body[n+4];
  if(points[0].distanceTo(new Vector2(x,-y).multiplyScalar(.45/row.width))>.11)return null;
  return {pixels:normalized(points),depth:hand.spatial.map(p=>new Vector3(...p))};
}));

function match(points,target,old,relativeWeight){
  const screen=normalized(points.map(projectImage));
  return distance(screen,target,tips)+.31*distance(screen,target,palm)+relativeWeight*distance(screen,old,tips);
}

function candidate(frame,i){
  if(frame.contact||frame.approach||frame.cheekContact||frame.imageFit?.hands)return frame;
  pose(rig,frame);
  const copy=structuredClone(frame);
  for(const [n,side] of sides.entries()){
    const evidence=observed[i][n];
    if(!evidence||!frame[side]||frame.imageFit?.eyes?.[side])continue;
    const adjacent=observed.slice(Math.max(0,i-2),i+3).flatMap(o=>o[n]&&
      distance(evidence.pixels,o[n].pixels,palm)<.32?[o[n].pixels]:[]);
    if(adjacent.length<3)continue;
    const target=evidence.pixels.map((p,j)=>adjacent.reduce((v,o)=>v.add(o[j]),p.clone().multiplyScalar(2))
      .divideScalar(adjacent.length+2));
    const old=rig.hands[n].landmarkBones.map(world), previous=normalized(old.map(projectImage));
    const diff=distance(previous,target,tips);
    if(diff<.32)continue;
    const point=old[0], influence=.52*Math.min(1,(diff-.24)/.38);
    let best=old, score=match(old,target,previous,.08);
    const depth=evidence.depth;
    for(const mix of [0,influence,.65*influence]){
      const aligned=[point.clone()];
      for(const [j,p] of parents.entries()){
        const oldBone=old[j+1].clone().sub(old[p]);
        const desired=depth[j+1].clone().sub(depth[p]).setLength(oldBone.length());
        aligned.push(aligned[p].clone().add(blendBone(oldBone,desired,mix)));
      }
      for(const x of [0,-.30,.30])for(const y of [0,-.27,.27])for(const z of [0,-.23,.23]){
        const rotation=new Quaternion().setFromAxisAngle(axes[0],x*influence)
          .multiply(new Quaternion().setFromAxisAngle(axes[1],y*influence))
          .multiply(new Quaternion().setFromAxisAngle(axes[2],z*influence));
        const fit=aligned.map(p=>p.clone().sub(point).applyQuaternion(rotation).add(point));
        const error=match(fit,target,previous,.08);
        if(error<score){[best,score]=[fit,error];}
      }
    }
    if(best===old)continue;
    const from=best.map(projectImage), c=center(from), w=width(from);
    const refined=best.map(p=>p.clone());
    for(const [j,base] of fingers.entries()){
      const index=base+3, delta=target[tips[j]].clone().multiplyScalar(w).add(c).sub(from[index]).clampLength(0,.056);
      const chain=refined.slice(base,index+1);
      const goal=refined[index].clone().add(new Vector3(delta.x,delta.y,0));
      setFinger(refined,base,chainDirections(chain.map(p=>p.clone()),chain,goal),.75*influence);
    }
    if(match(refined,target,previous,.08)<score)best=refined;
    const wrist=new Vector3(...frame[side][0]);
    copy[side]=best.map(p=>p.clone().sub(point).add(wrist).toArray());
    delete copy.imageFit?.palms?.[side];
  }
  return copy;
}

const next={...clip,frames:clip.frames.map(candidate)};
await writeFile(output,JSON.stringify(validateLandmarks(next)));
