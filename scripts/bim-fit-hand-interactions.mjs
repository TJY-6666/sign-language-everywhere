import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { directionFrame, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { chainDirections, setFinger, setShape } from './bim-fit-paired-hands.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';

const dense = { samplesPerFrame: 8, meshStride: 1 };
const names = ['L','R'];
const parent = [0,1,2,3,0,5,6,7,0,9,10,11,0,13,14,15,0,17,18,19];
const fingers = [5,9,13,17];
const fistPoints = [5,6,9,10,13,14,17,18];
const fistSurface = [5,6,8,9,10,12,13,14,16,17,18,20];
const tips = [8,12,16,20];
const curl = [[79,157,194],[82,160,194],[85,164,194],[88,168,194]].map(row=>row.map(a=>a*Math.PI/180));
const fan = [-.23,.074,.136];
const v = a => new Vector3(...a);
const clamp = (x,a,b) => Math.min(b,Math.max(a,x));
const ease = t => { const x=clamp(t,0,1);return x*x*(3-2*x); };
const mean = (points, indices) => indices.reduce((sum,i)=>sum.add(points[i]),points[0].clone().multiplyScalar(0)).divideScalar(indices.length);
const projected = (x,y,z) => new Vector3(x*(viewDistance-z)/viewDistance,viewHeight+y*(viewDistance-z)/viewDistance,z);
const protectedFrame = frame=>frame.contact||frame.cheekContact||frame.approach;
const ringOutline = [2,3,4,8,7,6,5];
const ringArea = p=>Math.abs(ringOutline.reduce((area,k,j)=>area+p[k].cross(p[ringOutline[(j+1)%ringOutline.length]]),0))/2;
const pointing = plan=>plan.mode==='point-to-hand'||plan.mode==='supported-index';
const supportMarker = (p,plan,active)=>plan.mode==='point-to-hand' ? p[active?8:plan.at].clone() :
  mean(p,active?[0,5,17]:[0,5,9,13,17]);

function orient(points, along, normal, side) {
  const base = directionFrame(points[5].clone().sub(points[17]),points[9].clone().sub(points[0]));
  const across = along.clone().cross(normal.clone().multiplyScalar(side ? 1 : -1));
  const turn = directionFrame(across,along).multiply(base.invert());
  return points.map(p=>p.clone().applyQuaternion(turn));
}

function digitDirections(points,base,aim) {
  const old = points.slice(base,base+4);
  for (let j=0;j<3;j++) {
    const bone = old[j+1].clone().sub(old[j]);
    points[base+j+1]=points[base+j].clone().add(blendBone(bone,aim.clone().setLength(bone.length()),.76-j*.08));
  }
}

function eyePoint(rig, n) {
  return projectImage(rig.head.localToWorld(new Vector3(n?-.053:.053,.113,.13)));
}

function handState(rig, n) {
  const part = joint=>world(rig.joints.get(names[n]+'_'+joint));
  const shoulder=part('Shoulder'), elbow=part('Elbow'), wrist=part('Wrist');
  const actual=rig.hands[n].landmarkBones.map(world);
  return {part,shoulder,elbow,wrist,actual,local:actual.map(p=>p.clone().sub(wrist))};
}

function measured(rig, clip, plan) {
  const issues = {};
  const flag = (key,i) => (issues[key]??=[]).push(i);
  const [first,last]=plan.span;
  const actualY=[];
  const synchronized=[];
  for (let i=first;i<=last;i++) {
    pose(rig,clip.frames[i]);
    const [l,r] = rig.hands.map((_,n)=>handState(rig,n));
    const hands = [l,r].map(h=>h.actual.map(projectImage));
    if (plan.mode==='eye-cups') {
      for (const [n,p] of hands.entries()) {
        const eye=eyePoint(rig,n), sign=n?-1:1;
        const span=p[8].y-p[4].y;
        if (p[4].y>=eye.y-.014||p[8].y<=eye.y+.010||span<.054||span>.138
            || sign*(p[9].x-eye.x)<.002 || Math.abs(p[4].x-eye.x)>.068 || Math.abs(p[8].x-eye.x)>.067) {
          flag('eye_cup_does_not_enclose_eye',i);
        }
      }
    } else if (plan.mode==='stacked-palms') {
      const mark = p=>p[9].clone().lerp(p[12],.56);
      const gap = mark(hands[0]).distanceTo(mark(hands[1]));
      const top = (plan.active ? r : l).actual[10];
      const below = (plan.active ? l : r).actual[10];
      if (gap > .029 || hands[0][12].distanceTo(hands[1][12])>.041) flag('overlap_gap',i);
      if (top.z-below.z < .023) flag('overlap_order',i);
      const front = hands[plan.active];
      const axis = front[12].clone().sub(front[9]);
      if (hands[0][12].clone().sub(hands[0][9]).angleTo(hands[1][12].clone().sub(hands[1][9])) > .45 ||
          axis.angleTo(front[9].clone().set(...plan.along)) > .35 ||
          front[5].distanceTo(front[17])<Math.min(.065,.56*plan.width))
        flag('stacked_fingers_fan_apart',i);
    } else if (plan.mode==='palm-platform') {
      const index=i-first;
      const upper=hands[plan.active], support=hands[1-plan.active];
      const screen=(p)=>support[0].clone().set(p[0],p[1]+shoulderHeight-viewHeight);
      const [tip,,angle]=plan.top[index];
      const mark=mean(support,fingers);
      if (mark.distanceTo(screen(plan.lower[index]))>.067 ||
          Math.abs(support[12].y-support[0].y)>.063 || support[12].distanceTo(support[0])<.099)
        flag('supporting_palm_drifts',i);
      if (plan.observed.includes(i)) {
        const upperTip=mean(upper,tips);
        if(upperTip.distanceTo(screen(tip))>.085)flag('upper_hand_misses_support_path',i);
        const sourceGap=screen(tip).distanceTo(screen(plan.lower[index]));
        const avatarGap=upperTip.distanceTo(mark);
        const allowance=plan.visible_support>=4?.022:.034;
        if(sourceGap<.074 && avatarGap>sourceGap+allowance)flag('upper_and_support_hands_separate',i);
        const touch=plan.touch?.[i];
        if(touch&&upper[touch.digit].distanceTo(mark)>touch.gap+.025)flag('upper_fingertip_misses_palm',i);
        const direction=upper[12].clone().sub(upper[9]);
        if(Math.hypot(...angle)>.055 && direction.angleTo(direction.clone().set(...angle))>.60)
          flag('upper_fingers_wrong_direction',i);
      }
    } else if (pointing(plan)) {
      const n=plan.active, side=[l,r];
      const [a,b]=[supportMarker(side[n].actual,plan,true),supportMarker(side[1-n].actual,plan,false)].map(projectImage);
      const [point,support,tip,wrist]=plan.positions[i-first].map(([x,y])=>new Vector3(x,y,0));
      const shown=hands[n][8].clone().sub(hands[n][5]);
      const expected=tip.sub(wrist);
      const v2=hands[n][8].clone().set(expected.x,expected.y);
      if (Math.abs(a.distanceTo(b)-point.distanceTo(support))>.049 ||
          a.clone().lerp(b,.5).distanceTo(a.clone().set((point.x+support.x)/2,(point.y+support.y)/2+shoulderHeight-viewHeight))>.075)
        flag('point_misses_support',i);
      if (shown.length()<.045 || shown.angleTo(v2)>.73)flag('supporting_sign_index_wrong',i);
    } else if (plan.mode==='carried-wrists') {
      const [a,b]=plan.positions[i-first];
      const expected=Math.hypot(a[0]-b[0],a[1]-b[1]);
      if(hands[0][0].distanceTo(hands[1][0])>expected+.045)flag('carried_wrists_separate',i);
      const closest=Math.min(...fistSurface.flatMap(j=>fistSurface.map(k=>hands[0][j].distanceTo(hands[1][k]))));
      if(closest>.042)flag('carried_hand_gap',i);
      if([l,r].some((h,n)=>plan.fists[n].includes(i)&&fingers.filter(j=>h.actual[j].distanceTo(h.actual[j+3])>.070).length>=2))
        flag('carried_fingers_open',i);
    } else if (plan.mode==='transverse-forearm') {
      const expected=plan.positions[i-first];
      for(const [n,h] of [l,r].entries()){
        const wrist=projectImage(h.wrist), elbow=projectImage(h.elbow);
        if(wrist.distanceTo(wrist.clone().set(expected[n][0],expected[n][1]+shoulderHeight-viewHeight))>.084)
          flag('transverse_wrist_off_route',i);
        const expectedSlope=expected[n][1]-plan.elbows[i-first][n][1];
        if(n===plan.active&&Math.abs(wrist.y-elbow.y-expectedSlope)>.092)flag('transverse_forearm_slopes',i);
      }
      if(plan.ordering&&(l.wrist.z-r.wrist.z)*plan.ordering<-.035)flag('transverse_forearms_reversed',i);
    } else if (plan.mode==='opposing-cups') {
      for(const [n,p] of hands.entries()){
        const center=mean(p,fingers), upper=mean(p,[8,12,16]);
        const [thumb,opening]=plan.relations[i-first][n];
        const display=p[4].clone().sub(center);
        if(display.x*(n?-1:1)>thumb[0]*(n?-1:1)*.50||upper.y-p[4].y<(opening[1]-thumb[1])*.59)
          flag('opposing_cup_collapses',i);
        const real=[l,r][n].local;
        const shown=directionFrame(real[5].clone().sub(real[17]),real[9]);
        const want=directionFrame(v(plan.across[i-first][n]),v(plan.along[i-first][n]));
        if(shown.angleTo(want)>.57)flag('opposing_hand_turn_off',i);
      }
    } else if (plan.mode==='synchronized-wrists') {
      synchronized.push([l,r].map(h=>projectImage(h.wrist).y-shoulderHeight+viewHeight));
    } else if (plan.mode==='linked-fists') {
      const expected=plan.positions[i-first];
      const rendered=[l,r].map(h=>projectImage(mean(h.actual,fistPoints)));
      const sourceGap=Math.hypot(expected[0][0]-expected[1][0],expected[0][1]-expected[1][1]);
      const nearest=Math.min(...fistSurface.flatMap(a=>fistSurface.map(b=>hands[0][a].distanceTo(hands[1][b]))));
      if(rendered[0].distanceTo(rendered[1])>sourceGap+.028||
          (plan.observed.includes(i)&&plan.gaps[i-first]<.020&&nearest>plan.gaps[i-first]+.024))flag('fists_separate',i);
      if(rendered.some((p,n)=>p.distanceTo(p.clone().set(expected[n][0],expected[n][1]+shoulderHeight-viewHeight))>.070))
        flag('linked_fists_off_route',i);
      if([l,r].some(h=>fingers.filter(j=>h.actual[j].distanceTo(h.actual[j+3])>.071).length>=2))
        flag('linked_fingers_open',i);
    } else if (plan.mode==='near-hand') {
      const pair=plan.pair.map((j,n)=>hands[n][j]);
      const expected=plan.positions[i-first].map(p=>pair[0].clone().set(p[0],p[1]+shoulderHeight-viewHeight));
      const gapTolerance=plan.observed.includes(i)?.031:.043;
      if(pair[0].distanceTo(pair[1])>expected[0].distanceTo(expected[1])+gapTolerance)flag('near_hand_gap',i);
      if(pair[0].clone().lerp(pair[1],.5).distanceTo(expected[0].lerp(expected[1],.5))>.083)
        flag('near_hand_midpoint_off',i);
    } else {
      const rings=hands.map(p=>p[4].clone().lerp(p[8],.5));
      if (rings[0].distanceTo(rings[1])>.110 ||
          Math.min(...[12,16,20].flatMap(a=>[12,16,20].map(b=>hands[0][a].distanceTo(hands[1][b]))))>.027) {
        flag('joined_hands_apart',i);
      }
      if (hands.some(p=>p[4].distanceTo(p[8])>.038)) flag('joined_ring_opens',i);
      if (hands.some(p=>ringArea(p)<.00052)) flag('joined_ring_turns_edge_on',i);
      const source = plan.wrists[i-first];
      if(hands[0][0].x-hands[1][0].x < .62*(source[0][0]-source[1][0])) flag('joined_wrists_collapse',i);
      actualY.push((hands[0][0].y+hands[1][0].y)/2);
    }
  }
  if(plan.mode==='synchronized-wrists'){
    const median=values=>values.slice().sort((a,b)=>a-b)[Math.floor(values.length/2)];
    const offset=[0,1].map(n=>median(synchronized.map((current,i)=>current[n]-plan.heights[i][n])));
    const peak=[];
    for(const n of [0,1]){
      const source=plan.heights.map(p=>p[n]);
      const shown=synchronized.map(p=>p[n]);
      const sourceRange=Math.max(...source)-Math.min(...source);
      const shownRange=Math.max(...shown)-Math.min(...shown);
      if(sourceRange && shownRange<sourceRange*.70)peak.push(n);
    }
    for(const [i,current] of synchronized.entries()){
      const delta=current.map((y,n)=>y-plan.heights[i][n]-offset[n]);
      if(delta.some((d,n)=>Math.abs(d)>(peak.includes(n)?.052:.087)))flag('paired_wrist_amplitude_off',first+i);
      if(Math.abs(delta[0]-delta[1])>.078)flag('paired_wrist_timing_diverges',first+i);
    }
  }
  if (plan.mode==='joined-descent') {
    const y=plan.wrists.map(p=>(p[0][1]+p[1][1])/2);
    for (const i of plan.descents) {
      const offset=i-first;
      const peak=y.slice(Math.max(0,offset-8),offset)
        .reduce((max,value,j)=>value>y[max]?Math.max(0,offset-8)+j:max, Math.max(0,offset-8));
      if (actualY[peak]-actualY[offset] < .65*(y[peak]-y[offset])) flag('joined_descent_too_small',i);
    }
  }
  return Object.entries(issues).map(([issue,frames])=>({issue,frames:[...new Set(frames)]}))
    .filter(item=>item.frames.length>=3);
}

function goal(rig, plan, i, n, states, trial) {
  const shape=states[n].local;
  const sign=n?-1:1;
  const [first,last]=plan.span;
  const index=clamp(i,first,last)-first;
  if(plan.mode==='eye-cups'){
    const eye=eyePoint(rig,n);
    const source=plan.shape[n];
    const size=eyePoint(rig,0).distanceTo(eyePoint(rig,1));
    const shapePoints=[new Vector3()];
    for(let j=1;j<21;j++){
      const k=parent[j-1];
      const original=shape[j].clone().sub(shape[k]);
      const dx=source[j][0]-source[k][0],dy=source[j][1]-source[k][1];
      const direction=new Vector3(dx,dy,Math.hypot(dx,dy)*trial.shapeDepth);
      shapePoints[j]=shapePoints[k].clone().add(direction.setLength(original.length()));
    }
    const aperture=mean(shapePoints,[4,8,9]);
    const sourceCenter=mean(source.map(p=>new Vector3(p[0],p[1],0)),[4,8,9]);
    const z=.224+trial.depth+aperture.z;
    const center=projected(eye.x+sourceCenter.x*size,eye.y+sourceCenter.y*size,z);
    return [shapePoints,center.sub(aperture)];
  }

  if(plan.mode==='stacked-palms'){
    const source=plan.wrists[index];
    const along=new Vector3(plan.along[0],plan.along[1],.20+trial.shapeDepth).normalize();
    const normal=new Vector3(.04*sign,-.24,.96);
    const flat=orient(shape,along,normal,n);
    for(const digit of fingers)digitDirections(flat,digit,along);
    const marker=mean(flat,[9,10,11,12]);
    const bodyOffset=source[n][1]-plan.wrists[Math.floor(plan.wrists.length/2)][n][1];
    const front=n===plan.active;
    const center=projected(plan.center[0]+(front?0:sign*.010),plan.center[1]+.35*bodyOffset+(front?.009:0)+shoulderHeight-viewHeight,
      .273+trial.depth+(front?trial.layer:0));
    return [flat,center.sub(marker)];
  }

  if(plan.mode==='palm-platform'){
    const supporting=n!==plan.active;
    const [lowerX,lowerY]=plan.lower[index];
    const [[tipX,tipY],palmDirection,fingerDirection]=plan.top[index];
    const depth=.258+trial.depth+(supporting?trial.layer*.35:0);
    if(!supporting){
      const along=new Vector3(...palmDirection,.026).normalize();
      const aim=new Vector3(...fingerDirection,.028+trial.shapeDepth*.08).normalize();
      const shaped=shape.map(p=>p.clone());
      const turned=orient(shaped,along,new Vector3(0,aim.y<-.65 ? -.4 : -.85,.68),n);
      for(const [j,p] of shaped.entries())p.lerp(turned[j],.79);
      if(Math.hypot(...fingerDirection)>.050)
        for(const finger of fingers)digitDirections(shaped,finger,aim);
      const target=projected(tipX,tipY+shoulderHeight-viewHeight,depth);
      const [wx,wy]=plan.wrists[index][n];
      const wrist=projected(wx,wy+shoulderHeight-viewHeight,depth-.025);
      const desired=target.sub(mean(shaped,[8,12,16,20]));
      const touch=plan.touch?.[i];
      if(touch){
        const [tx,ty]=touch.tip;
        const exact=projected(tx,ty+shoulderHeight-viewHeight,depth).sub(shaped[touch.digit]);
        desired.lerp(exact,.62);
      }
      const near=Math.hypot(tipX-lowerX,tipY-lowerY)<.076;
      return [shaped,desired.lerp(wrist,near?.07:.23)];
    }
    const along=new Vector3(-sign,.02,.20+trial.shapeDepth).normalize();
    const normal=new Vector3(.03*sign,.91,.21);
    const flat=orient(shape,along,normal,n);
    for(const digit of fingers)digitDirections(flat,digit,along);
    const center=projected(lowerX,lowerY+shoulderHeight-viewHeight,depth);
    return [flat,center.sub(flat[9])];
  }

  if(pointing(plan)){
    const active=n===plan.active;
    const [point,support,tip,wrist]=plan.positions[index].map(([x,y])=>new Vector3(x,y,0));
    const markers=[point,support];
    const xy=markers[active?0:1];
    const gap=point.distanceTo(support);
    const z=.249+trial.depth+(active?trial.layer*.65:0);
    const shaped=shape.map(p=>p.clone());
    if(active){
      const axis=tip.clone().sub(wrist).normalize();
      const aimed=axis.clone().multiplyScalar(.112).add(shape[5]);
      aimed.z=shape[5].z+(trial.shapeDepth-.10)*.24;
      const original=shape.slice(5,9);
      const directions=chainDirections(original.map(p=>p.clone()),original,aimed);
      setFinger(shaped,5,directions,.94);
    }
    const offset=gap<.014?(active?1:-1)*.006:0;
    const destination=projected(xy.x,xy.y+shoulderHeight-viewHeight+offset,z);
    return [shaped,destination.sub(supportMarker(shaped,plan,active))];
  }

  if(plan.mode==='near-hand'){
    const marker=states[n].actual[plan.pair[n]];
    const p=projectImage(marker);
    const other=projectImage(states[1-n].actual[plan.pair[1-n]]);
    const [x,y]=plan.positions[index][n];
    const target=p.clone().lerp(other,.46).lerp(p.clone().set(x,y+shoulderHeight-viewHeight),.87);
    const z=clamp(marker.z+trial.depth+(n?1:-1)*(trial.layer-.072)*1.85,.09,.54);
    return [shape,projected(target.x,target.y,z).sub(shape[plan.pair[n]])];
  }

  if(plan.mode==='linked-fists'){
    const [x,y]=plan.positions[index][n];
    const [otherX,otherY]=plan.positions[index][1-n];
    const current=states[n];
    if(trial.localClose){
      const pair=states.map(h=>h.actual.map(projectImage));
      const closest=fistSurface.flatMap(a=>fistSurface.map(b=>({a,b,gap:pair[0][a].distanceTo(pair[1][b])})))
        .sort((a,b)=>a.gap-b.gap)[0];
      const endpoints=[pair[0][closest.a],pair[1][closest.b]];
      const handWidth=projectImage(current.wrist);
      const change=endpoints[1-n].clone().sub(endpoints[n]).setLength(
        Math.min(.048,Math.max(0,(closest.gap-Math.max(.007,plan.gaps[index]))*.46)));
      const z=clamp(current.wrist.z+trial.depth+(n?1:-1)*(trial.layer-.072),.16,.52);
      return [shape,projected(handWidth.x+change.x,handWidth.y+change.y,z)];
    }
    const axis=new Vector3(...plan.axes[index][n],shape[9].z*.36).normalize();
    const normal=shape[5].clone().sub(shape[17]).cross(shape[9].clone().sub(shape[0])).normalize().multiplyScalar(sign);
    const desired=orient(shape,axis,normal,n);
    if([5,9,13,17].some(j=>desired[j].distanceTo(desired[j+3])>.063))setShape(desired,n,.86,false,curl,fan);
    const mark=mean(desired,fistPoints);
    const center=mean(current.actual,fistPoints).lerp(mean(states[1-n].actual,fistPoints),.42);
    const z=clamp(center.z+trial.depth+(n?1:-1)*(trial.layer-.072)*1.5,.14,.52);
    const screenDistance=Math.hypot(x-otherX,y-otherY);
    const adjustment=plan.gaps[index]<.024?Math.min(.29,trial.separation/Math.max(.065,screenDistance)):0;
    return [desired,projected(x+(otherX-x)*adjustment,y+(otherY-y)*adjustment+shoulderHeight-viewHeight,z).sub(mark)];
  }

  if(plan.mode==='transverse-forearm'){
    const [x,y]=plan.positions[index][n];
    const depth=trial.reach ? .22+trial.depth+(n?-1:1)*plan.ordering*trial.layer :
      Math.max(.25,states[n].wrist.z)+trial.depth+(n?-1:1)*plan.ordering*(trial.layer-.035);
    const projectedDepth=clamp(depth,.18,trial.reach?.57:.51);
    return [shape,projected(x,y+shoulderHeight-viewHeight,projectedDepth)];
  }

  if(plan.mode==='carried-wrists'){
    const [x,y]=plan.positions[index][n];
    const [otherX,otherY]=plan.positions[index][1-n];
    const side=states[n];
    const depth=clamp(Math.max(.28,side.wrist.z)+(n?1:-1)*(trial.layer-.072)+trial.depth,.20,.53);
    const strength=.10+trial.separation*4;
    const destination=projected(x+(otherX-x)*strength,y+(otherY-y)*strength+shoulderHeight-viewHeight,depth);
    const shaped=shape.map(p=>p.clone());
    if(plan.fists[n].some(frame=>Math.abs(i-frame)<=1))setShape(shaped,n,.88,false,curl,fan);
    return [shaped,destination];
  }

  if(plan.mode==='opposing-cups'){
    const [x,y]=plan.positions[index][n];
    const current=states[n];
    const shown=directionFrame(shape[5].clone().sub(shape[17]),shape[9].clone().sub(shape[0]));
    const source=directionFrame(v(plan.across[index][n]),v(plan.along[index][n]));
    const turn=shown.clone().slerp(source,.82).multiply(shown.invert());
    const expected=shape.map(p=>p.clone().applyQuaternion(turn));
    if (plan.digits) {
      for (const [j,base] of [1,...fingers].entries()) {
        setFinger(expected,base,plan.digits[index][n][j].map(v),.88);
      }
      const center=mean(expected,fingers);
      const [thumb,opening]=plan.relations[index][n];
      const scale=(viewDistance-current.wrist.z)/viewDistance;
      const raised=mean(expected,[8,12,16]);
      for (const base of [1,5,9,13]) {
        const end=expected[base+3].clone();
        if (base===1) {
          end.x+=clamp(center.x+thumb[0]*scale-end.x,-.055,.055);
          end.y+=clamp(center.y+thumb[1]*scale-end.y,-.062,.062);
        } else {
          end.y+=clamp(center.y+opening[1]*scale-raised.y,-.044,.044);
        }
        const chain=expected.slice(base,base+4);
        setFinger(expected,base,chainDirections(chain.map(p=>p.clone()),chain,end),.88);
      }
    }
    const projectedWrist=projectImage(current.wrist);
    projectedWrist.lerp(projectedWrist.clone().set(x,y+shoulderHeight-viewHeight),.67);
    return [expected,projected(projectedWrist.x,projectedWrist.y,clamp(current.wrist.z+trial.depth,.16,.53))];
  }

  if(plan.mode==='synchronized-wrists'){
    const point=projectImage(states[n].wrist);
    const z=clamp(Math.max(trial.forwardFloor??.06,states[n].wrist.z)+trial.depth,.06,.52);
    const [x,y]=plan.positions[index][n];
    const across=point.x+clamp(x-point.x,-.10,.10)*.68;
    return [shape,projected(across,y+shoulderHeight-viewHeight,z)];
  }

  const source=plan.wrists[index];
  const low = clamp((-.21-(source[0][1]+source[1][1])*.5)/.13,0,1);
  const along=new Vector3(-sign*(.91-.20*low),.46-.94*low,.14+trial.shapeDepth).normalize();
  const normal=new Vector3(sign*.08,-.25+.32*low,trial.anchor?-.96:.96);
  const ring=orient(shape,along,normal,n);
  setShape(ring,n,1,true,curl,fan);
  const tip=mean(ring,[4,8]);
  const z=.205+trial.depth+tip.z+n*trial.layer;
  const wristSpan=source[0][0]-source[1][0];
  const spread=trial.separation+low*clamp((wristSpan-.18)*.29,.002,.019);
  const screenY=shoulderHeight-viewHeight+source[n][1]+.052-.113*low;
  const tipY=screenY+.5*(source[1-n][1]-source[n][1]);
  const center=projected(plan.center_x[index]+sign*spread,
                         screenY,z);
  const wrist=center.sub(tip);
  for (const [j,digit] of [9,13,17].entries()) {
    const x=plan.center_x[index]+sign*((j===0?.003:.007+j*.009));
    const y=tipY+plan.fingertip_y[index][j];
    const end=projected(x,y,z-.006-j*.006).sub(wrist);
    const rest=ring.slice(digit,digit+4);
    setFinger(ring,digit,chainDirections(rest.map(p=>p.clone()),rest,end),.90);
  }
  return [ring,wrist];
}

function apply(rig, clip, plan, trial) {
  const [first,last]=plan.span;
  const fade = trial.anchor ? 9 : 6;
  const [a,b]=[Math.max(0,first-fade),Math.min(clip.frames.length-1,last+fade)];
  if(clip.frames.slice(a,b+1).some(protectedFrame))return null;
  const next={...clip,frames:clip.frames.slice()};
  for(let i=a+1;i<b;i++){
    const blend=Math.min(ease((i-a)/(first-a||1)),ease((b-i)/(b-last||1)));
    pose(rig,clip.frames[trial.anchor && i<first?a:trial.anchor && i>last?b:i]);
    const current=sides.map((_,n)=>handState(rig,n));
    const frame=structuredClone(clip.frames[i]);
    for(const [n,side] of sides.entries()){
      const h=current[n];
      const [shape,wrist]=goal(rig,plan,i,n,current,trial);
      const hint=projectImage(h.elbow);
      if(plan.elbows){
        const [x,y]=plan.elbows[clamp(i,first,last)-first][n];
        hint.lerp(hint.clone().set(x,y+shoulderHeight-viewHeight),blend*(trial.reach?1:.78));
      }
      const firm=plan.mode==='transverse-forearm'?.97:.76;
      const guide=[hint.x+(n?-1:1)*trial.elbow, hint.y+viewHeight-shoulderHeight-trial.elbow*.6,firm];
      setWristPosition(rig.joints,names[n],n?-1:1,h.wrist.clone().lerp(wrist,blend),guide,
        ['near-hand','linked-fists','transverse-forearm','carried-wrists'].includes(plan.mode));
      const offset=h.shoulder.clone().sub(v(frame.pose[n]));
      const now=h.part('Wrist');
      frame.pose[n+2]=h.part('Elbow').sub(offset).toArray();
      frame.pose[n+4]=now.clone().sub(offset).toArray();
      frame[side]=shape.map((p,j)=>h.local[j].clone().lerp(p,blend).add(now).sub(offset).toArray());
      delete frame[side+'TrackingWeight'];
    }
    delete frame.imageFit;
    next.frames[i]=frame;
  }
  return next;
}

function closeJoinedTips(rig, clip, plan, issues, amount) {
  const gaps = new Set(issues.find(issue=>issue.issue==='joined_hands_apart')?.frames??[]);
  const updated={...clip,frames:clip.frames.slice()};
  for (let i=plan.span[0];i<=plan.span[1];i++) {
    const weight=gaps.has(i)?amount:gaps.has(i-1)||gaps.has(i+1)?amount*.36:0;
    if(!weight || protectedFrame(clip.frames[i]))continue;
    pose(rig,clip.frames[i]);
    const states=rig.hands.map((_,n)=>handState(rig,n));
    const p=states.map(h=>h.actual.map(projectImage));
    const [[a,b,gap]]= [12,16,20].flatMap(j=>[12,16,20].map(k=>[j,k,p[0][j].distanceTo(p[1][k])]))
      .sort((u,v)=>u[2]-v[2]);
    if(gap<.018 || gap>.065)continue;
    const frame=structuredClone(clip.frames[i]);
    for (const [n,side] of sides.entries()) {
      const h=states[n], own=n?b:a, other=n?a:b;
      const actual=h.actual[own], movement=p[1-n][other].clone().sub(p[n][own])
        .multiplyScalar(.48*(viewDistance-actual.z)/viewDistance);
      const local=h.local.map(x=>x.clone());
      const base=own-3;
      const chain=local.slice(base,own+1);
      const end=local[own].clone().add(new Vector3(movement.x,movement.y,0));
      setFinger(local,base,chainDirections(chain.map(q=>q.clone()),chain,end),weight);
      const wrist=v(frame.pose[n+4]);
      frame[side]=local.map(q=>q.add(wrist).toArray());
    }
    updated.frames[i]=frame;
  }
  return updated;
}

const buffered=[];
for await(const part of process.stdin)buffered.push(part);
const request=JSON.parse(Buffer.concat(buffered));
let clip=validateLandmarks(request.clip);
const rig=await previewRig(clip);
const report=[];
const verified=[];
let preview=null;
let previewIndex=null;
for(const plan of request.plans){
  const before=measured(rig,clip,plan);
  const test={mode:plan.mode,frames:plan.span,focus:plan.span[0],before,accepted:false};
  report.push(test);
  if(request.check||!before.length){
    if(!before.length)verified.push(plan);
    continue;
  }
  let best=null;
  async function consider(proposed,trial) {
    const after=measured(rig,proposed,plan);
    if(verified.some(other=>measured(rig,proposed,other).length))return;
    const physics=await auditPhysics(proposed,rig,dense);
    const cost=after.reduce((n,a)=>n+a.frames.length,0)+physics.checks.reduce((n,a)=>n+a.samples*.8,0);
    if(!best || cost<best.cost)best={clip:proposed,cost,after,physics,trial};
  }
  if(plan.mode==='joined-descent' && before.every(issue=>issue.issue==='joined_hands_apart')){
    for(const amount of [.65,.88,1]){
      await consider(closeJoinedTips(rig,clip,plan,before,amount),{fingerGap:amount});
      if(best?.cost===0)break;
    }
  }
  if(plan.mode==='linked-fists'&&before.every(issue=>issue.issue==='fists_separate')){
    for(const [depth,layer] of [[.01,.072],[.024,.102],[.051,.045],[.037,.115]]){
      const trial={depth,layer,separation:.027,shapeDepth:.10,elbow:0,anchor:false,localClose:true};
      const candidate=apply(rig,clip,plan,trial);
      if(!candidate)break;
      await consider(candidate,trial);
      if(best?.cost===0)break;
    }
  }
  if(plan.mode==='synchronized-wrists'){
    for(const [forwardFloor,depth,elbow] of [[.19,0,.025],[.24,.018,.045],[.29,.02,.06]]){
      const trial={depth,layer:.07,separation:.035,shapeDepth:.12,elbow,forwardFloor,anchor:false};
      const candidate=apply(rig,clip,plan,trial);
      if(!candidate)break;
      await consider(candidate,trial);
      if(best?.cost===0)break;
    }
  }
  if(plan.mode==='transverse-forearm' && clip.armScale?.some(scale=>scale>1.07)){
    for(const [depth,layer,elbow,anchor] of [[.12,.02,0,true],[.16,.02,0,true],[.19,.04,.035,false],[.12,.04,-.035,false]]){
      const trial = {depth,layer,elbow,anchor,reach:true};
      const proposed = apply(rig,clip,plan,trial);
      if(!proposed)continue;
      await consider(proposed,trial);
      if(best?.cost===0)break;
    }
  }
  const variants = [[0,.071,.035,.14,0],[.024,.084,.036,.08,0],[-.018,.088,.032,.20,0],
    [.038,.066,.030,.08,.025],[0,.097,.038,.26,.027],[.018,.062,.027,.14,-.025],
    [.018,.080,.034,.02,.035],[.030,.093,.037,.20,-.022]];
  if(['near-hand','linked-fists'].includes(plan.mode))variants.push([.02,.124,.032,.12,.026],[.02,.028,.032,.12,.026],
    [.064,.115,.032,.08,.045],[.064,.035,.032,.08,-.045]);
  if(['transverse-forearm','carried-wrists','supported-index'].includes(plan.mode))variants.push(
    [.07,.072,.025,.12,.056],[.035,.13,.030,.10,.065],[.048,.021,.015,.14,-.018],
    [.092,.112,.031,.13,.078],[.038,.034,.035,.17,.062]);
  for(const anchor of [false,true]){
    if(best?.cost===0)break;
    for(const [depth,layer,separation,shapeDepth,elbow] of variants){
      const trial={depth,layer,separation,shapeDepth,elbow,anchor};
      const proposed=apply(rig,clip,plan,trial);
      if(!proposed)break;
      await consider(proposed,trial);
      if(best?.cost===0)break;
    }
    if(best?.cost===0)break;
  }
  if(!best){test.reason='existing reviewed contact would be changed';continue;}
  if(plan.mode==='joined-descent'&&best.physics.passed&&best.after.length&&
      best.after.every(issue=>issue.issue==='joined_hands_apart')){
    for(const amount of [.65,.88,1]){
      await consider(closeJoinedTips(rig,best.clip,plan,best.after,amount),{...best.trial,fingerGap:amount});
      if(best.cost===0)break;
    }
  }
  Object.assign(test,{after:best.after, physics:best.physics, trial:best.trial,accepted:best.cost===0});
  if(test.accepted){
    clip=best.clip;
    verified.push(plan);
  }
  else {
    test.reason='source or physics checks still fail';
    if(request.preview && (!preview || (!best.after.length && report[previewIndex].after.length))){
      preview=best.clip;
      previewIndex=report.length-1;
    }
  }
}
console.log(JSON.stringify({clip,report,preview,previewIndex}));
