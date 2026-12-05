import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewHeight } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { pose, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [motion,evidence] = process.argv.slice(2);
const load = async path => JSON.parse(await readFile(path,'utf8'));
const motionBytes=await readFile(motion);
const motion_sha256=createHash('sha256').update(motionBytes).digest('hex');
const clip=validateLandmarks(JSON.parse(motionBytes)), {rows,source_sha256}=await load(evidence);
if (clip.frames.length!==rows.length) throw new Error('Replay and locked source frame counts differ');

const sides=['left','right'], names=['L','R'];
const tips=[4,8,12,16,20], bases=[2,5,9,13,17], palm=[0,5,9,13,17];
const involved=[4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20];
const two=a=>new Vector2(a[0],a[1]);
const vec=a=>new Vector3(...a);
const good=h=>h?.label_agrees && h.cost<=(h.supporting_views>=2?.82:.59);
const avg=list=>list.reduce((sum,value)=>sum+value,0)/Math.max(1,list.length);
const percentile=(list,q)=>list.length?[...list].sort((a,b)=>a-b)[Math.floor((list.length-1)*q)]:null;
const mean=(points,ids)=>ids.reduce((sum,i)=>sum.add(points[i]),new Vector2()).divideScalar(ids.length);
const width=points=>Math.max(.022,points[5].distanceTo(points[17]),points[0].distanceTo(points[9]));
const length=(p,a,b)=>p[a].distanceTo(p[b]);
function closest(a,b){
  let best=null, distance=Infinity;
  for(const j of [0,...involved])for(const k of [0,...involved]){
    if(j===0&&k===0)continue;
    const gap=a[j].distanceToSquared(b[k]);
    if(gap>=distance)continue;
    distance=gap;
    best=[a[j],b[k]];
  }
  return {distance:Math.sqrt(distance),between:best[1].clone().sub(best[0])};
}
const cameraY=shoulderHeight-viewHeight;

function confirmsDigit(source, rendered, base, end, extended) {
  const rays=points=>[points[end-1].clone().sub(points[base]),points[end].clone().sub(points[end-1])];
  const [proximal,distal]=rays(rendered);
  if(proximal.lengthSq()<1e-7||distal.lengthSq()<1e-7)return false;
  if(!extended)return proximal.angleTo(distal)>1.03;
  const [first,last]=rays(source);
  return proximal.angleTo(distal)<.58 && first.add(last).angleTo(proximal.add(distal))<.52;
}

function sourceFrame(row){
  if(!row.body||row.width<34)return null;
  const center=two(row.body[0]).lerp(two(row.body[1]),.5);
  const project=p=>two(p).sub(center).multiply(new Vector2(.45/row.width,-.45/row.width)).add(new Vector2(0,cameraY));
  const face=row.face?.map(project);
  const hands=row.hands.map((h,n)=>{
    const bodyWrist=project(row.body[n+4]);
    const elbow=project(row.body[n+2]);
    const tracked = good(h)&&project(h.xy[0]).distanceTo(bodyWrist)<.12;
    const points=tracked?h.xy.map(project):null;
    const wrist=points?.[0]??bodyWrist;
    const forearm=wrist.clone().sub(elbow);
    const active=wrist.y>cameraY-.47 && (forearm.y>-.13||Math.abs(wrist.x)<.22);
    const trusted=(row.visibility?.[n+4]??0)>.84||tracked;
    return {wrist,elbow,active,trusted,points,shape:points?h.spatial.map(vec):null};
  });
  return {hands,face};
}

function relativeShape(source,rendered){
  const c=mean(source,palm), d=mean(rendered,palm);
  const a=width(source), b=width(rendered);
  return avg(tips.map(j=>source[j].clone().sub(c).divideScalar(a).distanceTo(rendered[j].clone().sub(d).divideScalar(b))));
}

function faceAnchor(rig,source,shown,face){
  if(!face||!source.points)return null;
  const faces=[[-.053,.113,.13],[.053,.113,.13],[-.034,.025,.123],[.034,.025,.123],
    [0,.025,.123],[0,-.088,.055]];
  const rigFace=faces.map(p=>projectImage(rig.head.localToWorld(vec(p))));
  const sourceWidth=face[0].distanceTo(face[1]);
  if(sourceWidth<.068)return null;
  const ratio=rigFace[0].distanceTo(rigFace[1])*1.25/sourceWidth;
  const anchors=[...face.slice(0,4),face[2].clone().lerp(face[3],.5),face[4]];
  const pairs=tips.flatMap(j=>anchors.flatMap((point,k)=>
    point?[{j,k,delta:source.points[j].clone().sub(point)}]:[]));
  pairs.sort((a,b)=>a.delta.lengthSq()-b.delta.lengthSq());
  const {j,k,delta}=pairs[0];
  const sourceDistance=delta.length();
  if(sourceDistance>.060)return null;
  const shift=rigFace[k].clone().addScaledVector(delta,ratio).sub(shown[j]);
  return {digit:j,anchor:k,distance:shift.length(),shift:shift.toArray(),
    limit:k>=4&&sourceDistance<.035?.050:.075};
}

const source=rows.map(sourceFrame), rig=await previewRig(clip);
const independent=[[],[]], close=[], head=[], byFrame=[];
for(const [i,frame] of clip.frames.entries()){
  const reference=source[i];
  if(!reference)continue;
  pose(rig,frame);
  const spatial=rig.hands.map(h=>h.landmarkBones.map(world));
  const shown=spatial.map(points=>points.map(projectImage));
  const item={index:i,hands:[]};
  for(const [n,obs] of reference.hands.entries()){
    if(!obs.active||!obs.trusted)continue;
    const observed=shown[n];
    const elbow=projectImage(world(rig.joints.get(names[n]+'_Elbow')));
    const residual=observed[0].clone().sub(obs.wrist);
    const sourceForearm=obs.wrist.clone().sub(obs.elbow);
    const replayForearm=observed[0].clone().sub(elbow);
    const result={index:i,wrist:residual.length(),wristResidual:residual.toArray(),
      observedWrist:obs.wrist.toArray(),elbow:obs.elbow.distanceTo(elbow)};
    // Foreshortened forearms have little reliable direction in a single view.
    if(obs.points && sourceForearm.length()>=.12 && replayForearm.length()>=.10){
      result.forearmDeviation=Math.abs(sourceForearm.angleTo(replayForearm));
    }
    if(obs.points){
      result.shape=relativeShape(obs.points,observed);
      const length3d=length(obs.shape,0,9);
      if(length3d>.001){
        const extended = [], folded = [];
        for(const [k,j] of bases.entries()){
          const end=tips[k], middle=end-1;
          const p=obs.shape[j], distal=obs.shape[end].clone().sub(obs.shape[middle]);
          const lead=obs.shape[middle].clone().sub(p);
          const straight=distal.angleTo(lead);
          if(k>0&&straight>.90&&length(obs.shape,j,end)<.75*length3d)folded.push(k);
          if(straight<.48&&length(obs.shape,j,end)>.89*length3d)extended.push(k);
        }
        result.missedDigits = [
          ...extended.filter(k=>length(observed,bases[k],tips[k])<.62*width(observed)&&
            length(obs.points,bases[k],tips[k])>.80*width(obs.points) &&
            !confirmsDigit(obs.shape,spatial[n],bases[k],tips[k],true)).map(k=>`extend-${k}`),
          ...folded.filter(k=>length(observed,bases[k],tips[k])>1.00*width(observed)&&
            length(obs.points,bases[k],tips[k])<.67*width(obs.points) &&
            !confirmsDigit(obs.shape,spatial[n],bases[k],tips[k],false)).map(k=>`fold-${k}`),
        ];
        result.strongDigitMistakes = result.missedDigits.length;
      }
      const face=faceAnchor(rig,obs,observed,reference.face);
      if(face!==null){
        result.face=face;
        head.push({index:i,hand:n,...face});
      }
    }
    independent[n].push(result);
    item.hands[n]=result;
  }
  if(reference.hands.every(h=>h.active&&h.points)){
    const [a,b]=reference.hands.map(h=>h.points);
    const sourceGap=closest(a,b).distance;
    if(sourceGap<=.053){
      const model=closest(...shown);
      item.handGap={source:sourceGap,rendered:model.distance,direction:model.between.normalize().toArray()};
      if(sourceGap<.035)close.push([i,sourceGap,model.distance]);
    }
  }
  byFrame.push(item);
}

function summarize(records) {
  const seen=records.filter(r=>r.shape!==undefined);
  const offset=[0,1].map(n=>percentile(seen.map(r=>r.wristResidual[n]),.50));
  const visibleByFrame=new Map(seen.map(r=>[r.index,r]));
  const motions=[];
  const digitMistakesByJoint={};
  for(const row of seen){
    for(const digit of row.missedDigits??[])(digitMistakesByJoint[digit]??=[]).push(row.index);
    const old=visibleByFrame.get(row.index-4);
    if(!old || two(row.observedWrist).distanceTo(two(old.observedWrist))<.082)continue;
    motions.push(two(row.wristResidual).distanceTo(two(old.wristResidual)));
  }
  return {
    active:records.length,
    visible:seen.length,
    wristP90:percentile(records.map(r=>r.wrist),.90),
    elbowP90:percentile(records.map(r=>r.elbow),.90),
    forearmFrames:seen.filter(row=>row.forearmDeviation!==undefined).length,
    forearmMiss:seen.filter(row=>row.forearmDeviation>Math.PI/3 && row.elbow>.105).map(row=>row.index),
    shapeP90:percentile(seen.map(row=>row.shape),.90),
    digitMistakes:records.filter(r=>r.strongDigitMistakes>0).map(r=>r.index),
    digitMistakesByJoint,
    wristOffset:seen.length?offset:null,
    wristPathP90:percentile(seen.map(row=>two(row.wristResidual).distanceTo(two(offset))),.90),
    wristStrokeP90:percentile(motions,.90),
    observedStrokePairs:motions.length,
  };
}
const nearMiss=close.filter(([,target,actual])=>actual>target+.049).map(([i])=>i);
const faceMiss=head.filter(({distance,limit})=>distance>limit).map(({index})=>index);
const faceMissByAnchor={};
for(const face of head){
  if(face.distance>face.limit){
    const id=`${face.hand}-${face.digit}-${face.anchor}`;
    (faceMissByAnchor[id]??=[]).push(face.index);
  }
}
const summary={hands:Object.fromEntries(sides.map((side,n)=>[side,summarize(independent[n])])),
  visibleNearFrames:close.length, nearMiss, visibleFaceFrames:head.length, faceMiss, faceMissByAnchor};
console.log(JSON.stringify({source_sha256,motion_sha256,summary,frames:byFrame}));
