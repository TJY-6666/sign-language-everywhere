import fs from 'node:fs/promises';
import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage, shoulderHeight, viewHeight, viewDistance } from '../extension/avatar/image-fit.js';
import { applyLandmarkPose, validateLandmarks } from '../extension/avatar/landmarks.js';
import { previewRig } from './bim-preview-rig.mjs';

const [input, sourceTargets, output, report] = process.argv.slice(2);
const read = async file => JSON.parse(await fs.readFile(file,'utf8'));
const clip = validateLandmarks(await read(input));
const proposals = await read(sourceTargets);
const { joints, hands, head } = await previewRig(clip);
const indices = [0,4,5,8,9,12,13,16,17,20,21];
const tips = [4,8,12,16,20];
const world = node=>node.getWorldPosition(new Vector3());
const screen = ([x,y])=>new Vector2(x,y+shoulderHeight-viewHeight);
const rendered = (side,i)=>i===21
  ? world(hands[side].landmarkBones[0]).lerp(world(hands[side].landmarkBones[9]),.58)
  : world(hands[side].landmarkBones[i]);
function handScreen(entry) {
  const points=entry.observed.map(screen);
  return [...points,points[0].clone().lerp(points[9],.58)];
}
const changes=[];
const previous=[null,null];
function median(values) {
  values.sort((a,b)=>a-b);
  return values[values.length>>1];
}
function torsoOverlap(a,b,forearm) {
  const p=new Vector3();
  let overlap=0;
  for (let step=forearm?0:3;step<=7;step++) {
    p.lerpVectors(a,b,step/7);
    if (p.y>1.35 || p.y<.65) continue;
    const radius=.20+.05*Math.max(0,1-Math.abs(p.y-1.20)/.25);
    const radial=Math.hypot(p.x,p.z/.60);
    overlap+=Math.max(0,radius+(forearm ? .035 : .025)-radial)**2;
  }
  return overlap;
}
function elbowSolution(shoulder,wrist,lengths,target,previousElbow) {
  const [upper,lower]=lengths;
  const axis=wrist.clone().sub(shoulder), reach=axis.length();
  if (reach >= upper+lower-.0001 || reach <= Math.abs(upper-lower)+.0001) return null;
  axis.normalize();
  const along=(upper**2-lower**2+reach**2)/(2*reach);
  const radius=Math.sqrt(Math.max(0,upper**2-along**2));
  const normal=new Vector3(0,0,1).cross(axis).normalize();
  if (normal.lengthSq()<.1) normal.set(1,0,0);
  const second=axis.clone().cross(normal).normalize();
  const center=shoulder.clone().addScaledVector(axis,along);
  let best=null;
  for (let a=0;a<36;a++) {
    const angle=2*Math.PI*a/36;
    const elbow=center.clone().addScaledVector(normal,radius*Math.cos(angle))
      .addScaledVector(second,radius*Math.sin(angle));
    // Favor a visible forearm and a continuous bend when several depths project to the same place.
    const error=projectImage(elbow).distanceToSquared(target)
      + .18*Math.max(0,.035-elbow.z)**2 + .13*Math.max(0,elbow.z-.28)**2
      + 5*torsoOverlap(elbow,wrist,true) + 1.4*torsoOverlap(shoulder,elbow,false)
      + (previousElbow ? .10*elbow.distanceToSquared(previousElbow) : 0);
    if (!best || error<best.error) best={elbow,error};
  }
  return best;
}
function poseToSource(frame, entry, index, both, meeting) {
  const side=entry.side==='left'?0:1;
  const label=side?'R':'L';
  const shoulder=world(joints.get(label+'_Shoulder'));
  const oldElbow=world(joints.get(label+'_Elbow'));
  const oldWrist=world(joints.get(label+'_Wrist'));
  const lengths=[oldElbow.distanceTo(shoulder),oldWrist.distanceTo(oldElbow)];
  const observed=handScreen(entry);
  const seen=indices.map(i=>projectImage(rendered(side,i)));
  const correction=indices.map((id,k)=>observed[id].clone().sub(seen[k]));
  const move=new Vector2(median(correction.map(p=>p.x)),median(correction.map(p=>p.y)));
  const from=projectImage(oldWrist);
  const wristTarget=screen(entry.wrist);
  const destination=from.clone().add(move).lerp(wristTarget,.60);
  if (meeting) {
    const marker=rendered(side,meeting.digits[side]);
    const direct=observed[meeting.digits[side]].clone().sub(projectImage(marker));
    destination.lerp(from.clone().add(direct.clampLength(0,.22)),.74*meeting.weight);
  }
  const palmLink=meeting?.palm?.mover===side?meeting.palm:null;
  if (palmLink) {
    const receiver=1-side;
    const center=projectImage(rendered(receiver,21));
    const length=projectImage(rendered(receiver,0)).distanceTo(projectImage(rendered(receiver,9)));
    const target=center.addScaledVector(palmLink.offset,length);
    const move=target.sub(projectImage(rendered(side,palmLink.point)));
    destination.lerp(from.clone().add(move.clampLength(0,.17)),.88);
  }
  if (entry.face_points && !meeting?.palm) {
    const eyes=projectImage(head.localToWorld(new Vector3(0,.113,.130)));
    const lips=projectImage(head.localToWorld(new Vector3(0,.025,.123)));
    const chin=projectImage(head.localToWorld(new Vector3(0,-.088,.055)));
    const eyeWidth=projectImage(head.localToWorld(new Vector3(-.084,.113,.117)))
      .distanceTo(projectImage(head.localToWorld(new Vector3(.084,.113,.117))));
    const mouth=entry.mouth_height;
    const faceScale=([x,y])=>new Vector2(eyes.x+x*eyeWidth,y<=mouth
      ? eyes.y+y/mouth*(lips.y-eyes.y)
      : lips.y+(y-mouth)/(1-mouth)*(chin.y-lips.y));
    const offsets=tips.map(i=>faceScale(entry.face_points[i]).sub(projectImage(rendered(side,i))));
    const faceMove=new Vector2(median(offsets.map(p=>p.x)),median(offsets.map(p=>p.y)))
      .lerp(offsets[tips.indexOf(entry.face_anchor)],.58);
    // A face-aligned solution supplies the side and height. The source wrist
    // still constrains the route when avatar head and shoulder proportions differ.
    if (faceMove.length()<.29) destination.lerp(from.clone().add(faceMove),.84);
  }
  destination.lerp(from,1-entry.weight);
  const targetElbow=screen(entry.elbow);
  const keep=previous[side]?.index===index-1?previous[side]:null;
  const depthBias=palmLink ? rendered(1-side,21).z+.045 : entry.face_near ? .23 : both ? .24 : .17;
  let best=null;
  for (let d=0;d<=30;d++) {
    const depth=.055+d*.012;
    const scale=(viewDistance-depth)/viewDistance;
    const wrist=new Vector3(destination.x*scale,destination.y*scale+viewHeight,depth);
    const fit=elbowSolution(shoulder,wrist,lengths,targetElbow,keep?.elbow);
    if (!fit) continue;
    const error=fit.error+(palmLink ? .80 : .12)*(depth-depthBias)**2+(keep?.depth ? .14*(depth-keep.depth)**2 : 0);
    if (!best || error<best.error) best={...fit,error,wrist,depth,index};
  }
  if (!best) return;
  previous[side]=best;
  const offset=new Vector3(...frame.pose[side]);
  frame.pose[side+2]=best.elbow.clone().sub(shoulder).add(offset).toArray();
  frame.pose[side+4]=best.wrist.clone().sub(shoulder).add(offset).toArray();
  const oldHand=new Vector3(...frame[entry.side][0]);
  frame[entry.side]=frame[entry.side].map(coords=>new Vector3(...coords).sub(oldHand)
    .add(new Vector3(...frame.pose[side+4])).toArray());
  applyLandmarkPose(joints,hands,frame);
  const thumb=alignExtendedThumb(frame[entry.side],side,observed,entry.weight);
  frame[entry.side]=thumb.points;
  changes.push({frame:index,side:entry.side,rule:palmLink?'palm-route':entry.face_near?'face-route':meeting?'meeting-route':'observed-route',
    thumb_adjusted:thumb.adjusted,
    before_wrist:from.distanceTo(wristTarget),after_wrist:projectImage(best.wrist).distanceTo(wristTarget),
    before_elbow:projectImage(oldElbow).distanceTo(targetElbow),after_elbow:projectImage(best.elbow).distanceTo(targetElbow)});
}
function alignExtendedThumb(points,side,observed,weight) {
  const goal=observed[4].clone().sub(observed[2]);
  const scale=goal.length()/Math.max(.001,observed[9].distanceTo(observed[0]));
  const band=Math.min(1,Math.max(0,(scale-.48)/.15))*weight;
  if (!band) return {points,adjusted:false};
  const thumb=projectImage(rendered(side,4)).sub(projectImage(rendered(side,2)));
  const palm=projectImage(rendered(side,9)).distanceTo(projectImage(rendered(side,0)));
  goal.setLength(scale*palm);
  const pivot=new Vector3(...points[2]);
  const segments=points.slice(3,5).map(coords=>new Vector3(...coords).sub(pivot));
  let best={x:0,z:0,error:thumb.distanceToSquared(goal)};
  // Tune the two outer thumb bones against the visible projected direction.
  const xAxis=new Vector3(1,0,0), zAxis=new Vector3(0,0,1);
  for (let x=-4;x<=4;x++) {
    for (let z=-4;z<=4;z++) {
      const vec=segments[1].clone().applyAxisAngle(xAxis,x*.10).applyAxisAngle(zAxis,z*.10);
      const delta=new Vector2(vec.x-segments[1].x,vec.y-segments[1].y);
      const error=thumb.clone().add(delta).distanceToSquared(goal)+.000004*(x*x+z*z);
      if (error<best.error) best={x,z,error};
    }
  }
  const corrected=points.slice();
  for (let i=3;i<=4;i++) corrected[i]=segments[i-3].applyAxisAngle(xAxis,best.x*.10*band)
    .applyAxisAngle(zAxis,best.z*.10*band).add(pivot).toArray();
  return {points:corrected,adjusted:!!(best.x||best.z)};
}
function palmMeeting(markers, receiver) {
  const hand=markers[receiver];
  const length=hand[9].distanceTo(hand[0]);
  if (length<.025 || [8,12,16,20].some(i=>hand[i].distanceTo(hand[i-3])/length<.63)) return null;
  const mover=1-receiver;
  const points=markers[mover];
  const point=[6,10,14,18].reduce((a,b)=>points[a].distanceTo(hand[21])<points[b].distanceTo(hand[21])?a:b);
  const offset=points[point].clone().sub(hand[21]).divideScalar(length);
  return offset.length()<.40?{mover,point,offset}:null;
}
function closestPair(entries) {
  if (entries?.length!==2) return null;
  const pair=entries.slice().sort((a,b)=>a.side.localeCompare(b.side));
  const markers=pair.map(handScreen);
  if (markers[0][21].distanceTo(markers[1][21])>.29) return null;
  let best=null;
  for (const l of indices.slice(1)) {
    for (const r of indices.slice(1)) {
      const gap=markers[0][l].distanceTo(markers[1][r]);
      const score=gap-(l===21||r===21 ? .015 : 0);
      if (!best || score<best.score) best={digits:[l,r],gap,score};
    }
  }
  const palm=palmMeeting(markers,0) || palmMeeting(markers,1);
  return best?.gap<.051 ? {...best,palm} : null;
}
const nearby=clip.frames.map((_,index)=>closestPair(proposals.frames[index]));
for (const [index,frame] of clip.frames.entries()) {
  const entries=proposals.frames[index];
  if (!entries?.length) continue;
  const {pitch=0,yaw=0,roll=0}=frame.head??{};
  head.rotation.set(pitch,yaw,roll,'ZXY');
  applyLandmarkPose(joints,hands,frame);
  const span=nearby.slice(Math.max(0,index-2),index+3);
  const hit=nearby[index];
  const supported=hit && span.filter(Boolean).length>=3;
  const meeting=supported ? {...hit,weight:Math.min(1,(.055-hit.gap)/.035)} : null;
  if (meeting?.palm && span.filter(hit=>hit?.palm?.mover===meeting.palm.mover).length<3) meeting.palm=null;
  const order=entries.slice();
  if (meeting?.palm && order[0].side===(meeting.palm.mover?'right':'left')) order.reverse();
  for (const entry of order) poseToSource(frame,entry,index,entries.length===2,meeting);
}
await fs.writeFile(output,JSON.stringify(validateLandmarks(clip)));
await fs.writeFile(report,JSON.stringify({gaps:proposals.gaps,changes}));
