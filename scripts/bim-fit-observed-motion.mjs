import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { closestProjectedPair, projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';

const parents = [0,1,2,3,0,5,6,7,0,9,10,11,0,13,14,15,0,17,18,19];
const tips = [4,8,12,16,20];
const palm = [5,9,13,17];
const anchor = [0,5,9,13,17];
const names = ['L','R'];
const dense = {samplesPerFrame:8,meshStride:1};
const quality = hand => hand && hand.cost <= (hand.label_agrees ? .60 : .38);
const v = p => new Vector3(...p);
const xy = p => new Vector2(p[0],p[1]);
const clipProtected = frame => frame.contact || frame.approach || frame.cheekContact;
const avg = values => values.reduce((sum,x)=>sum+x,0)/Math.max(1,values.length);
const clamp = (x,a,b)=>Math.max(a,Math.min(x,b));
const trajectory = process.argv.slice(6).includes('trajectory');
const idleOnly = process.argv.at(-1)==='idle';
const idlePhysics = process.argv.at(-1)==='idle-physics';
const boundaryOnly = process.argv.at(-1)==='boundary';
const shapeOnly = process.argv.at(-1)==='shape-only';
const forearmOnly = process.argv.at(-1)==='forearm';
const wristOnly = process.argv.at(-1)==='wrist-route';
const faceFocus = trajectory || process.argv.at(-1)==='face-focus';
const bodyRoute = trajectory || process.argv.at(-1)==='body-route';

function projections(row) {
  if (!row.body || row.width<36) return null;
  const center = xy(row.body[0]).lerp(xy(row.body[1]),.5);
  const at = p => xy(p).sub(center).multiply(new Vector2(.45/row.width,-.45/row.width));
  const depth = row.world_z && avg(row.world_z.slice(0,2));
  return row.hands.map((h,n)=>{
    const hand = (quality(h)||(trajectory||wristOnly)&&h?.supporting_views>=2&&h.cost<=.80) &&
      xy(h.xy[0]).distanceTo(xy(row.body[n+4]))<.24*row.width;
    const wrist = at(hand ? h.xy[0] : row.body[n+4]);
    const elbow = at(row.body[n+2]);
    const rest = wrist.y<-.52 && Math.abs(wrist.x)>.18 && Math.abs(wrist.x)<.47;
    const head = row.face?.slice(0,4).map(at);
    const near = hand && head && wrist.y>-.22 && h.xy.some(p=>head.some(q=>q.distanceTo(at(p))<.079));
    let face=null;
    if(faceFocus && near && row.face.length>=6){
      const eyes=head[0].clone().lerp(head[1],.5), mouth=head[2].clone().lerp(head[3],.5);
      const refs=[head[0],head[1],head[2],head[3],at(row.face[4]),at(row.face[5])];
      const width=head[0].distanceTo(head[1]), height=eyes.y-mouth.y;
      const pairs=tips.flatMap(j=>refs.map((p,k)=>({j,k,d:p.distanceTo(at(h.xy[j]))}))).sort((a,b)=>a.d-b.d);
      const {j,k,d}=pairs[0];
      if(d<.057 && width>.075 && height>.044){
        const rel=at(h.xy[j]).sub(refs[k]).divide(new Vector2(width,height));
        face={j,k,rel};
      }
    }
    return {wrist,elbow,rest,near,elbowSeen:(row.visibility?.[n+2]??0)>.88,
      bodyOnly:bodyRoute && !hand && (row.visibility?.[n+4]??0)>.92 &&
        (row.visibility?.[n+2]??0)>.87 && wrist.y>-.59 && wrist.y<.58,
      face,
      points:hand ? h.xy.map(at) : null,
      bones:hand ? h.spatial.slice(1).map((p,i)=>v(p).sub(v(h.spatial[parents[i]]))) : null,
      approach:row.world_z ? clamp((depth-row.world_z[n+4])*.74,0,.45) : null
    };
  });
}

function sourceTargets(rows) {
  const data = rows.map(projections);
  return data.map((row,i)=>row?.map((side,n)=>{
    if(!side.points && !side.rest && !side.bodyOnly) return null;
    const window = data.slice(Math.max(0,i-2),i+3).map(p=>p?.[n]).filter(Boolean);
    const known = window.filter(p=>p.points && p.wrist.distanceTo(side.wrist)<.14);
    if(side.points && known.length<3) return null;
    const neighbors = window.filter(p=>p.rest===side.rest);
    if((side.rest||side.bodyOnly) && neighbors.length<3) return null;
    const smooth = prop=>neighbors.reduce((sum,p)=>sum.add(p[prop]),new Vector2()).multiplyScalar(1/neighbors.length);
    const local = side.points && known.filter(s=>s.bones[8].angleTo(side.bones[8])<.55);
    const bones = local?.length>=3 ? side.bones.map((_,j)=>local.reduce((sum,s)=>sum.add(s.bones[j].clone().normalize()),new Vector3()).normalize()) : side.bones;
    const face=side.face && known.filter(p=>p.face?.k===side.face.k && p.face?.j===side.face.j).length>=3
      ?side.face:null;
    return {...side,wrist:side.wrist.clone().lerp(smooth('wrist'),.27),elbow:smooth('elbow'),bones,face};
  }));
}

function drawn(rig,n) {
  const part = joint=>world(rig.joints.get(names[n]+'_'+joint));
  return {part, wrist:part('Wrist'), shoulder:part('Shoulder'),elbow:part('Elbow'),points:rig.hands[n].landmarkBones.map(world)};
}

function facePosition(rig,ref) {
  if(!ref)return null;
  const onRig=(x,y,z)=>rig.head.localToWorld(new Vector3(x,y,z));
  const pts=[onRig(-.053,.113,.13),onRig(.053,.113,.13),onRig(-.034,.025,.126),onRig(.034,.025,.126),
    onRig(0,-.079,.095),onRig(0,.068,.150)];
  const drawn=pts.map(projectImage);
  const across=drawn[0].distanceTo(drawn[1])*1.28;
  const height=(drawn[0].y+drawn[1].y-drawn[2].y-drawn[3].y)/2;
  return drawn[ref.k].add(ref.rel.clone().multiply(new Vector2(across,height)));
}

function compare(hand,target,height,rig) {
  const p = hand.points.map(projectImage);
  const wrist = target.wrist.clone().add(new Vector2(0,height));
  const move = p[0].distanceTo(wrist);
  if(!target.points) return {move,shape:0,fit:move};
  const src=target.points;
  const length=pts=>Math.max(.06,pts[0].distanceTo(pts[9]));
  const measure=(indices)=>avg(indices.map(j=>p[j].clone().sub(p[0]).divideScalar(length(p))
     .distanceTo(src[j].clone().sub(src[0]).divideScalar(length(src)))));
  const shape=.65*measure(tips)+.35*measure(palm);
  const face=target.face ? p[target.face.j].distanceTo(facePosition(rig,target.face)):0;
  return {move,shape,face,fit:move+.085*shape+.64*face};
}

function measure(rig,clip,targets) {
  const issues = {}, fit = [], shape=[], elbows=[], wrists=[];
  const flag = (key,index)=> (issues[key]??=[]).push(index);
  for (const [i,row] of targets.entries()) {
    if(!row?.some(Boolean) || clipProtected(clip.frames[i]))continue;
    pose(rig,clip.frames[i]);
    for (const [n,target] of row.entries()) {
      if(!target)continue;
      const hand = drawn(rig,n), height=shoulderHeight-viewHeight;
      const m = compare(hand,target,height,rig);
      fit.push(m.fit);
      if(target.points)shape.push(m.shape);
      if(wristOnly && target.points && !target.near && target.wrist.y>-.47)wrists.push(m.move);
      if(target.rest && m.move>.15)flag(sides[n]+'_idle_hand_high',i);
      if((target.points||target.bodyOnly) && m.move>(target.near?.091:.115))flag(sides[n]+'_route_far',i);
      if(target.points && m.shape>.62)flag(sides[n]+'_finger_or_palm_differs',i);
      if(m.face>.075)flag(sides[n]+'_face_landing_off',i);
      if(forearmOnly && target.elbowSeen && target.points && target.wrist.distanceTo(target.elbow)>.12){
        const goal=target.elbow.clone().add(new Vector2(0,height));
        elbows.push(projectImage(hand.elbow).distanceTo(goal));
      }
    }
    if(row.every(t=>t?.points)){
      const closest=(a,b)=>Math.min(...tips.flatMap(j=>[...tips,...anchor].map(k=>a[j].distanceTo(b[k]))));
      const source=Math.min(closest(row[0].points,row[1].points),closest(row[1].points,row[0].points));
      const [l,r]=[0,1].map(n=>drawn(rig,n).points.map(projectImage));
      const gap=Math.min(closest(l,r),closest(r,l));
      if(source<.029 && gap>.061)flag('hand_approach_missing',i);
      if(source>.113 && gap<.025)flag('hand_approach_unexpected',i);
    }
  }
  const supported=Object.fromEntries(Object.entries(issues).filter(([,indices])=>
    indices.some((frame,i)=>i>=2&&frame-indices[i-2]<=3)));
  return {fit:avg(fit),shapeFit:avg(shape),shapeObservations:shape.length,observations:fit.length,
    ...(forearmOnly?{elbowFit:avg(elbows),elbowObservations:elbows.length}:{}),issues:supported,
    ...(wristOnly?{wristFit:avg(wrists),wristObservations:wrists.length}:{}),
    count:Object.values(supported).reduce((sum,indices)=>sum+indices.length,0)};
}

function fitElbows(rig,clip,targets,strength) {
  const height=shoulderHeight-viewHeight;
  const frames=clip.frames.map((original,i)=>{
    if(clipProtected(original)||original.imageFit?.hands)return original;
    const row=targets[i];
    if(!row?.some(target=>target?.elbowSeen&&target.points))return original;
    pose(rig,original);
    const frame=structuredClone(original);
    for(const [n,target] of row.entries()){
      const side=sides[n];
      if(!target?.elbowSeen||!target.points||!original[side]||original.imageFit?.eyes?.[side]||
         target.wrist.distanceTo(target.elbow)<=.12)continue;
      const hand=drawn(rig,n), shown=projectImage(hand.elbow);
      const wanted=target.elbow.clone().add(new Vector2(0,height));
      const neighbors=targets.slice(Math.max(0,i-3),i+4);
      const support=neighbors.filter(row=>row?.[n]?.elbowSeen&&row[n].points).length/7;
      const weight=strength*support*clamp((shown.distanceTo(wanted)-.04)/.08,0,1);
      if(weight<.10)continue;
      setWristPosition(rig.joints,names[n],n?-1:1,hand.wrist,[wanted.x,wanted.y-height,weight],true);
      const offset=hand.shoulder.clone().sub(v(frame.pose[n]));
      frame.pose[n+2]=hand.part('Elbow').sub(offset).toArray();
      frame.pose[n+4]=hand.wrist.clone().sub(offset).toArray();
      if(frame.imageFit?.elbows)delete frame.imageFit.elbows[side];
    }
    return frame;
  });
  return {...clip,frames};
}

function transfer(rig,clip,targets,trial) {
  const revised={...clip,frames:clip.frames.slice()};
  const wristCorrection=trial.wristOnly && targets.map((row,i)=>{
    const old=clip.frames[i];
    if(!row || clipProtected(old) || old.imageFit?.hands)return [null,null];
    pose(rig,old);
    const hands=sides.map((_,n)=>drawn(rig,n));
    const shown=hands.map(hand=>hand.points.map(projectImage));
    const observedGap=row.every(target=>target?.points)
      ?closestProjectedPair(row[0].points,row[1].points).length():Infinity;
    if(observedGap<.058 || closestProjectedPair(...shown).length()<.052)return [null,null];
    return row.map((target,n)=>{
      const side=sides[n];
      if(!target?.points || target.near || target.rest || target.wrist.y<=-.47 ||
         !old[side] || (old[side+'TrackingWeight']??1)<.97 || old.imageFit?.eyes?.[side])return null;
      return target.wrist.clone().add(new Vector2(0,shoulderHeight-viewHeight))
        .sub(projectImage(hands[n].wrist)).clampLength(0,.165);
    });
  });
  for(const [i,row] of targets.entries()){
    const old=clip.frames[i];
    if(!row?.some(Boolean)||clipProtected(old))continue;
    pose(rig,old);
    const frame=structuredClone(old);
    for(const [n,target] of row.entries()){
      if(!target)continue;
      const neighbors=targets.slice(Math.max(0,i-3),i+4);
      const amount=neighbors.filter(p=>p?.[n]).length/7;
      const w=amount*amount*(3-2*amount);
      const side=sides[n], h=drawn(rig,n);
      if(!old[side]&&!target.points&&!target.bodyOnly)continue;
      const source=target.wrist.clone().add(new Vector2(0,shoulderHeight-viewHeight));
      const renderedWrist=projectImage(h.wrist);
      const screen=renderedWrist.clone().lerp(source,trial.route*w);
      if(wristCorrection){
        const correction=wristCorrection[i][n];
        if(!correction)continue;
        const nearby=wristCorrection.slice(Math.max(0,i-3),i+4).map(row=>row[n]);
        const supported=nearby.filter(Boolean).length;
        if(supported<4)continue;
        const smooth=nearby.reduce((sum,p)=>p?sum.add(p):sum,new Vector2()).divideScalar(supported);
        screen.copy(renderedWrist).addScaledVector(smooth.lerp(correction,.34),trial.route*(supported/7)**2);
      }
      if (trajectory && target.points && trial.palm) {
        const delta=palm.reduce((sum,j)=>sum.add(target.points[j].clone().add(new Vector2(0,shoulderHeight-viewHeight))
          .sub(projectImage(h.points[j]))),new Vector2()).divideScalar(palm.length);
        screen.lerp(renderedWrist.clone().add(delta.clampLength(0,.32)),trial.palm*w);
      }
      const point=facePosition(rig,target.face);
      if(point){
        const rel=projectImage(h.points[target.face.j]).sub(projectImage(h.wrist));
        screen.lerp(point.clone().sub(rel),trial.landmark*w);
      }
      const depth=target.approach===null?h.wrist.z:clamp(.095+target.approach,.12,.48);
      const minDepth=trajectory && point?.y>.18 && Math.abs(point.x)<.18 ? .20 : .07;
      const z=wristCorrection?h.wrist.z:
        clamp(h.wrist.z+(trial.depth*(depth-h.wrist.z)+trial.layer*(n?1:-1)+(trial.forward??0))*w,minDepth,.58);
      const scale=(viewDistance-z)/viewDistance;
      const goal=new Vector3(screen.x*scale,viewHeight+screen.y*scale,z);
      const guide=projectImage(h.elbow).lerp(target.elbow.clone().add(new Vector2(0,shoulderHeight-viewHeight)),w*(trial.elbow??.62));
      const elbowGuide=wristCorrection?undefined:[guide.x,guide.y+viewHeight-shoulderHeight,trial.elbow??.7];
      setWristPosition(rig.joints,names[n],n?-1:1,goal,elbowGuide,Boolean(trial.elbow));
      const offset=h.shoulder.clone().sub(v(frame.pose[n]));
      const wrist=h.part('Wrist').sub(offset);
      frame.pose[n+2]=h.part('Elbow').sub(offset).toArray();
      frame.pose[n+4]=wrist.toArray();
      const points=[wrist.clone()];
      for(const [j,base] of parents.entries()){
        const held=h.points[j+1].clone().sub(h.points[base]);
        const observed=target.bones?.[j];
        const bone = observed?.lengthSq()>1e-4 ? blendBone(held,observed.clone().setLength(held.length()),trial.shape*w):held;
        points.push(points[base].clone().add(bone));
      }
      if(old[side]||target.points)frame[side]=points.map(p=>p.toArray());
      delete frame[side+'TrackingWeight'];
      if(frame.imageFit){
        delete frame.imageFit.hands;
        for(const name of ['wrists','elbows','palms','eyes'])delete frame.imageFit[name]?.[side];
      }
    }
    revised.frames[i]=frame;
  }
  return revised;
}

function sourceHandShapes(rig,clip,targets,amount){
  const frames=clip.frames.map((initial,i)=>{
    if(!targets[i]?.some(h=>h?.points)||clipProtected(initial)||initial.imageFit?.hands)return initial;
    pose(rig,initial);
    const frame=structuredClone(initial);
    for(const [n,side] of sides.entries()){
      const target=targets[i]?.[n];
      if(!target?.bones||!frame[side])continue;
      const evidence=targets.slice(Math.max(0,i-3),i+4).filter(row=>row?.[n]?.bones&&
        row[n].bones[8].angleTo(target.bones[8])<.60).length;
      if(evidence<4)continue;
      const actual=drawn(rig,n).points;
      const difference=compare(drawn(rig,n),target,shoulderHeight-viewHeight,rig).shape;
      const influence=amount*Math.min(1,(evidence-3)/3)*clamp((difference-.26)/.35,0,1);
      if(influence<.07)continue;
      const points=[v(frame[side][0])];
      for(const [j,base] of parents.entries()){
        const bone=actual[j+1].clone().sub(actual[base]);
        const direction=target.bones[j];
        const transferred=direction.lengthSq()>1e-5?blendBone(bone,direction.clone().setLength(bone.length()),influence):bone;
        points.push(points[base].clone().add(transferred));
      }
      frame[side]=points.map(p=>p.toArray());
      if(frame.imageFit?.palms)delete frame.imageFit.palms[side];
    }
    return frame;
  });
  return {...clip,frames};
}

function idleHandCandidates(rig,clip,rows,physics){
  const idle=[];
  const support=rows.map(projections);
  for (const [n,side] of sides.entries()) {
    const handFrames=rows.filter(row=>quality(row.hands[n])).length;
    if(handFrames>2 || clip.frames.some(f=>f.contact||f.approach?.target==='other_palm_side'))continue;
    const body=support.flatMap(p=>p?.[n]?[p[n]]:[]);
    const sign=n?-1:1;
    const confirmed=body.filter(h=>h.wrist.y<-.48 && h.wrist.x*sign>.12 && h.elbow.y<-.20);
    const bent=body.filter(h=>h.elbow.y>-.30 || h.wrist.y>-.23);
    const coverage=handFrames===0&&bent.length<=3?.62:.68;
    if(confirmed.length<Math.max(20,coverage*rows.length))continue;
    if(support.filter(p=>p?.[1-n].points&&p[1-n].wrist.y>-.40).length<12)continue;
    const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.round((values.length-1)*p)];
    const reference=new Vector2(percentile(confirmed.map(h=>h.wrist.x),.5),
      Math.max(-.50,percentile(confirmed.map(h=>h.wrist.y),.5))+shoulderHeight-viewHeight);
    const eligible=clip.frames.map((f,i)=>{
      pose(rig,f);
      const h=drawn(rig,n), seen=projectImage(h.wrist);
      return {i,h,score:seen.distanceTo(reference)+Math.max(0,h.wrist.z-.09)*.65,
        lifted:seen.y-reference.y>.113 || Math.abs(seen.x-reference.x)>.11};
    });
    const raised=eligible.filter(e=>e.lifted);
    const collidingRest=idlePhysics&&handFrames===0&&bent.length<=3&&
      physics.checks.some(issue=>issue.side===side&&issue.issue==='torso'&&issue.samples>=8);
    if(!collidingRest&&!raised.some((e,j)=>j>=3&&e.i-raised[j-3].i<=4))continue;
    const donor=eligible.filter(e=>!e.lifted&&!clipProtected(clip.frames[e.i])).sort((a,b)=>a.score-b.score)[0];
    if (!donor && !(idlePhysics&&handFrames===0&&bent.length<=3))continue;
    const referenceArm=(donor??eligible[0]).h;
    const originalUpper=referenceArm.elbow.clone().sub(referenceArm.shoulder);
    const originalLower=referenceArm.wrist.clone().sub(referenceArm.elbow);
    const neutralUpper=new Vector3(sign*.20,-.98,.08).setLength(originalUpper.length());
    const neutralLower=new Vector3(sign*.10,-.99,.06).setLength(originalLower.length());
    const rest=donor?[{strategy:'observed rest',upper:originalUpper,lower:originalLower}]:[];
    if(handFrames===0&&bent.length<=3)rest.unshift({strategy:'arm at side',upper:neutralUpper,lower:neutralLower});
    for(const {strategy,upper,lower} of rest){
      const newFrames=clip.frames.map(f=>{
        const copy=structuredClone(f), target=copy.pose;
        const anchor=v(target[n]);
        target[n+2]=anchor.add(upper).toArray();
        target[n+4]=anchor.add(lower).toArray();
        const sample=strategy==='observed rest'&&clip.frames[donor.i][side];
        copy[side]=sample?donor.h.points.map(p=>p.clone().sub(donor.h.wrist).add(anchor).toArray()):null;
        delete copy[side+'TrackingWeight'];
        if(copy.imageFit){
          delete copy.imageFit.hands;
          for(const name of ['wrists','elbows','palms','eyes'])delete copy.imageFit[name]?.[side];
        }
        return copy;
      });
      idle.push({candidate:{...clip,frames:newFrames},side,frames:raised.map(item=>item.i),donor:donor?.i??null,strategy});
    }
  }
  return idle;
}

function quietTailCandidates(rig,clip,rows){
  const proposals=[];
  for(const [n,side] of sides.entries()){
    const known=rows.flatMap((r,i)=>quality(r.hands[n])?[i]:[]);
    if(known.length<5 || clip.frames.some(f=>f.contact||f.approach?.target==='other_palm_side'))continue;
    const start=known.at(-1)+1;
    if(rows.length-start<14 || rows.length-start>rows.length*.58)continue;
    const clean=rows.slice(start+3).flatMap((row,i)=>{
      const hand=projections(row)?.[n];
      if(!hand||hand.elbow.y>-.27||Math.abs(hand.elbow.x)<.16)return [];
      return [{i:i+start+3,hand}];
    });
    if(clean.length<(rows.length-start-3)*.78)continue;
    const restful=(frame)=>{
      pose(rig,frame);
      const h=drawn(rig,n);
      return {h,score:Math.abs(projectImage(h.wrist).x-projectImage(h.elbow).x)*.6+
                           (h.wrist.z-h.elbow.z)*.35+h.wrist.y};
    };
    const available=clip.frames.slice(0,Math.min(start,8)).flatMap((frame,i)=>{
      const hand=projections(rows[i])?.[n];
      if(!hand||hand.wrist.y>-.47||clipProtected(frame))return [];
      return [{i,...restful(frame)}];
    }).sort((a,b)=>a.score-b.score);
    if(available.length<3)continue;
    const donor=available[0].h;
    const reset=clean.filter(({i})=>{
      if(clipProtected(clip.frames[i]))return false;
      const {h}=restful(clip.frames[i]);
      return projectImage(h.wrist).y-projectImage(donor.wrist).y>.111;
    });
    if(reset.length<6||clip.frames.slice(start).some(clipProtected))continue;
    const segments=[donor.elbow.clone().sub(donor.shoulder),donor.wrist.clone().sub(donor.elbow)];
    for(const [delay,duration] of [[0,8],[2,9],[4,8]]){
      const frames=clip.frames.map((frame,i)=>{
        if(i<=start+delay||clipProtected(frame))return frame;
        const w=clamp((i-start-delay)/duration,0,1);
        const blend=w*w*(3-2*w);
        const {h}=restful(frame);
        const output=structuredClone(frame);
        const anchor=v(output.pose[n]);
        const before=[h.elbow.clone().sub(h.shoulder),h.wrist.clone().sub(h.elbow)];
        for(const [j,k] of [n+2,n+4].entries())output.pose[k]=anchor.add(blendBone(before[j],segments[j],blend)).toArray();
        if(frame[side]){
          const shift=anchor.clone().sub(v(frame[side][0]));
          output[side]=frame[side].map(p=>v(p).add(shift).toArray());
          output[side+'TrackingWeight']=(frame[side+'TrackingWeight']??1)*(1-blend);
        }
        for(const key of ['wrists','elbows','palms','eyes']) {
          const fit=output.imageFit?.[key]?.[side];
          if(fit)fit[fit.length-1]*=1-blend;
        }
        if(output.imageFit?.hands)output.imageFit.hands*=1-blend;
        return output;
      });
      proposals.push({candidate:{...clip,frames},side,frames:reset.map(({i})=>i),donor:available[0].i,delay});
    }
  }
  return proposals;
}

function boundaryRestCandidate(clip,rows,physics){
  const frames=clip.frames.map(frame=>structuredClone(frame));
  const changed=[];
  for(const [n,side] of sides.entries()){
    const alignment=rows.map(row=>{
      const observed=projections(row)?.[n];
      return observed&&!quality(row.hands[n])&&observed.wrist.y<-.49&&
        Math.abs(observed.wrist.x)>.12&&observed.elbow.y<-.26;
    });
    for(const direction of [1,-1]){
      const start=direction===1?0:frames.length-1;
      const range=[];
      for(let i=start;i>=0&&i<frames.length&&alignment[i]&&!clipProtected(frames[i]);i+=direction)range.push(i);
      if(range.length<4 || range.length>frames.length*.48)continue;
      const first=Math.min(...range), last=Math.max(...range);
      const problem=physics.checks.some(c=>c.side===side&&c.ranges.some(([a,b])=>
        a/8<=last+1 && b/8>=first-1));
      if(!problem)continue;
      for(const [j,i] of range.entries()){
        const strength=Math.min(1,(range.length-j-1)/3);
        if(!strength)continue;
        const frame=frames[i];
        frame[side+'TrackingWeight']=(frame[side+'TrackingWeight']??1)*(1-strength);
        if(strength>=1)frame[side]=null;
        for(const field of ['wrists','elbows','palms','eyes'])delete frame.imageFit?.[field]?.[side];
        if(frame.imageFit&&!frames[i].left&&!frames[i].right)delete frame.imageFit.hands;
        changed.push([side,i]);
      }
    }
  }
  return changed.length?{candidate:{...clip,frames},changed}:null;
}

const [input,evidence,destination,report,mode,drafts] = process.argv.slice(2);
const clip = validateLandmarks(JSON.parse(await readFile(input,'utf8')));
const {rows,source_sha256,protected:protectedFrames=[]} = JSON.parse(await readFile(evidence,'utf8'));
if(clip.frames.length!==rows.length)throw new Error('Source and animation frame counts differ');
const rig=await previewRig(clip);
const targets=sourceTargets(rows);
for(const index of protectedFrames)targets[index]=null;
const before=measure(rig,clip,targets);
const physics=await auditPhysics(clip,rig,dense);
const qualityCost=m=>m.fit+.001*m.count;
let selected = {clip,source:before,physics,trial:null};
const records=[];
const shortJumps=[];
if(wristOnly){
  if(before.wristObservations>=10 && before.wristFit>.048){
    for(const route of [.88,.66,.44,.25]){
      const trial={wristOnly:true,route,shape:0};
      const candidate=transfer(rig,clip,targets,trial);
      const source=measure(rig,candidate,targets);
      if(source.wristFit>=before.wristFit*.92 || source.wristFit>=selected.source.wristFit ||
         source.shapeFit>before.shapeFit+.02 || source.count>before.count ||
         Object.keys(source.issues).some(key=>!(key in before.issues) && !key.endsWith('_route_far')))continue;
      const physics=await auditPhysics(candidate,rig,dense);
      records.push({source,physics,trial});
      if(physics.passed)selected={clip:candidate,source,physics,trial};
    }
  }
}else if(forearmOnly){
  if(before.elbowObservations>=12 && before.elbowFit>.075){
    for(const strength of [.85,.61,.41]){
      const candidate=fitElbows(rig,clip,targets,strength);
      const source=measure(rig,candidate,targets);
      if(source.elbowFit>=before.elbowFit*.90 || source.elbowFit>=selected.source.elbowFit ||
         source.fit>before.fit+.004 || source.shapeFit>before.shapeFit+.025 || source.count>before.count)continue;
      const physics=await auditPhysics(candidate,rig,dense);
      const trial={forearm:true,strength};
      records.push({source,physics,trial});
      if(physics.passed)selected={clip:candidate,source,physics,trial};
    }
  }
}else if(shapeOnly&&before.shapeObservations>=12){
  for(const amount of [.93,.72,.55,.38]){
    const candidate=sourceHandShapes(rig,clip,targets,amount);
    const source=measure(rig,candidate,targets);
    if(source.shapeFit>=selected.source.shapeFit*.93)continue;
    const after=await auditPhysics(candidate,rig,dense);
    const trial={shapeOnly:true,amount};
    records.push({source,physics:after,trial});
    if(after.passed)selected={clip:candidate,source,physics:after,trial};
  }
}else if(boundaryOnly){
  const result=boundaryRestCandidate(clip,rows,physics);
  if(result){
    const after=await auditPhysics(result.candidate,rig,dense);
    const source=measure(rig,result.candidate,targets);
    const count=report=>report.checks.reduce((n,c)=>n+c.samples,0);
    const trial={restFrames:result.changed};
    records.push({source,physics:after,trial});
    if(count(after)<count(physics))selected={clip:result.candidate,source,physics:after,trial};
  }
}else if(idleOnly||idlePhysics){
  const remaining=(result,side)=>result.checks.filter(issue=>!side||issue.side===side)
    .reduce((sum,issue)=>sum+issue.samples*(issue.issue==='continuity'?1:10),0);
  for(const {candidate,...idle} of [...idleHandCandidates(rig,clip,rows,physics),...quietTailCandidates(rig,clip,rows)]){
    const after=await auditPhysics(candidate,rig,dense);
    const source=measure(rig,candidate,targets);
    records.push({source,physics:after,trial:idle});
    const other=sides.find(side=>side!==idle.side);
    if(after.passed && !selected.trial ||
       idlePhysics && remaining(after)<remaining(selected.physics) && remaining(after,other)<=remaining(physics,other)){
      selected={clip:candidate,source,physics:after,trial:idle};
    }
  }
}else if(mode!=='check' && !shapeOnly && before.observations>=10){
  for(const [route,shape,depth,layer,palm,elbow,forward] of [
    ...(trajectory?[[.95,.83,.49,-.021,.48,.96,.027],[.94,.89,.35,.031,.43,.87,.03],
      [.90,.57,.44,0,.44,.94,.05],[.87,.44,.28,0,.50,.92,.020],[.91,.1,.16,0,.48,.96,.020],
      [.96,.95,.43,-.042,.55,.9,.006],[.91,.89,.37,.052,.49,.9,.04],[.72,.72,.42,0,.41,.83,.14]]:[]),
    ...(bodyRoute?[[1,.05,.03,0],[.83,.15,0,0],[.77,.15,.45,.055],[.81,.16,.38,-.055]]:[]),
    [.80,.94,.32,0],[.92,.90,.55,.025],[.93,.76,.38,-.035],[.72,.74,0,0],
    [.93,.36,.25,0],[.64,.94,.08,.040],[.60,.82,.16,-.033],[.82,.10,.10,0],
  ]){
    const trial={route,shape,depth,layer,palm,elbow,forward,landmark:.84*route};
    const variant=transfer(rig,clip,targets,trial);
    const source=measure(rig,variant,targets);
    if(qualityCost(source)>=qualityCost(before)*.94)continue;
    const physics=await auditPhysics(variant,rig,dense);
    records.push({source,physics,trial});
    const rank=p=>p.physics.passed ? qualityCost(p.source) :
      qualityCost(p.source)+.18+.001*p.physics.checks.reduce((s,c)=>s+c.samples,0);
    const entry={clip:variant,source,physics,trial};
    if(drafts && trajectory && !physics.passed &&
      physics.checks.every(issue=>issue.issue==='continuity')){
      const samples=physics.checks.reduce((sum,issue)=>sum+issue.samples,0);
      if(samples<=48)shortJumps.push({clip:variant,score:qualityCost(source)+samples*.002});
    }
    if(rank(entry)<rank(selected))selected=entry;
  }
}
if(drafts){
  shortJumps.sort((a,b)=>a.score-b.score);
  for(const [i,pending] of shortJumps.slice(0,3).entries()){
    await writeFile(join(drafts,`trajectory-draft-${i}.json`),JSON.stringify(pending.clip));
  }
}
if(destination)await writeFile(destination,JSON.stringify(selected.clip));
await writeFile(report,JSON.stringify({source_sha256,before,after:selected.source,physicsBefore:physics,
  physics:selected.physics,trial:selected.trial,variants:records}));
