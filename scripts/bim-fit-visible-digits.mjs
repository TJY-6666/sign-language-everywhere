import { readFile, writeFile } from 'node:fs/promises';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage } from '../extension/avatar/image-fit.js';
import { directionFrame, validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { chainDirections, setFinger, setShape } from './bim-fit-paired-hands.mjs';

const starts=[1,5,9,13,17];
const fold=[[79,157,194],[82,160,194],[85,164,194],[88,168,194]].map(row=>row.map(a=>a*Math.PI/180));
const fan=[-.23,.074,.136];
const dense={samplesPerFrame:8,meshStride:1};
const v=p=>new Vector3(...p);
const held=f=>f.contact||f.approach||f.cheekContact;
const ringOutline=[2,3,4,8,7,6,5];
const outlineArea=(points)=>Math.abs(ringOutline.reduce((sum,j,i)=>{
  const a=points[j],b=points[ringOutline[(i+1)%ringOutline.length]];
  return sum+a.x*b.y-a.y*b.x;
},0))/2;
const palmFrame=points=>directionFrame(points[5].clone().sub(points[17]),points[9].clone().sub(points[0]));

function digits(points) {
  const palm=points[0].distanceTo(points[9]);
  return starts.map((j,n)=>{
    const p=points[j+1].clone().sub(points[j]);
    const q=points[j+3].clone().sub(points[j+1]);
    const length=points[j+3].distanceTo(points[j])/Math.max(.001,palm);
    const angle=Math.cos(p.angleTo(q));
    return {length,angle,
      extended:angle>(n===0?.90:.72)&&length>(n===0?.97:n===4?.65:.75),
      folded:n>0&&angle<.24&&length<.82};
  });
}

function targets(rows) {
  const samples=rows.map(r=>r.hands.map((h,n)=>{
    if(!h||h.cost>1.05)return null;
    const p=h.spatial.map(v);
    if(p[0].distanceTo(p[9])<9)return null;
    const xy=h.xy.map(([x,y])=>new Vector3(x,-y,0));
    const visiblePalm=xy[0].distanceTo(xy[9]);
    if(visiblePalm<11)return null;
    const rays=starts.map(j=>xy[j+3].clone().sub(xy[j]).divideScalar(visiblePalm));
    const known=digits(p);
    const clearFist=known.slice(1).filter(d=>d.folded).length>=3;
    const thumbUp=rays[0].y>(clearFist?.82:1.35)&&Math.abs(rays[0].x)<.57*rays[0].y&&
      rays.slice(1).filter(d=>Math.abs(d.y)<.43).length>=3&&xy[4].y-xy[8].y>(clearFist?.57:.82)*visiblePalm&&
      (!r.hands[1-n]||h.label_agrees);
    if(!thumbUp&&h.cost>(h.supporting_views>=2?.73:h.label_agrees?.63:.44))return null;
    const open=known.slice(1).filter((digit,j)=>digit.extended&&rays[j+1].length()>.49).length>=3;
    const aperture=xy[4].distanceTo(xy[8])/visiblePalm;
    const spatialAperture=p[4].distanceTo(p[8])/p[0].distanceTo(p[9]);
    const ringArea=outlineArea(xy)/visiblePalm**2;
    const ring=aperture<.28&&spatialAperture<.39&&ringArea>.036&&known.slice(2).filter(d=>d.extended).length>=2;
    const opposition=[8,12,16,20].map(tip=>({tip,screen:xy[4].distanceTo(xy[tip])/visiblePalm,
      spatial:p[4].distanceTo(p[tip])/p[0].distanceTo(p[9])})).sort((a,b)=>a.screen-b.screen);
    const closest=opposition[0];
    const distinctTip=opposition[1].screen-closest.screen;
    const nearPinch=closest.screen<.12&&closest.spatial<.48&&distinctTip>.25;
    const pinch=!ring&&!thumbUp&&h.label_agrees&&h.cost<.52&&closest.screen<.25&&distinctTip>.19&&
      (closest.spatial<.32||nearPinch)?closest.tip:null;
    const curvedOpening=!pinch&&aperture>.34&&aperture<1.40&&rays[1].length()>.61&&
      rays.slice(2).every((p,j)=>p.length()<.68||known[j+2].folded)&&known[0].length>.64;
    const orientation=h.cost<.46&&h.label_agrees&&(open||ring||thumbUp)&&xy[5].distanceTo(xy[17])>.31*visiblePalm
      ?palmFrame(p):null;
    if(!thumbUp&&!ring&&!pinch&&!curvedOpening&&!open&&(known.filter(x=>x.folded).length<2||!known.some(x=>x.extended)))return null;
    const shape=thumbUp?['long','curled','curled','curled','curled']:
      ring?['ring','ring',...known.slice(2).map(x=>x.extended?'long':'?')]:
      curvedOpening?['arc','arc','curled','curled','curled']:known.map(x=>x.extended?'long':x.folded?'curled':'?');
    return {shape,open,thumbUp,ringArea,orientation,pinch,aperture:curvedOpening?spatialAperture:null,
      direction:starts.map(j=>p.slice(j+1,j+4).map((point,k)=>point.clone().sub(p[j+k]).normalize()))};
  }));
  for(const n of [0,1]){
    const direct=samples.flatMap((sample,i)=>sample[n]?.thumbUp?[i]:[]);
    for(let j=1;j<direct.length;j++){
      const [a,b]=direct.slice(j-1,j+1);
      if(b-a<2||b-a>5||samples.slice(a+1,b).some(s=>s[n]))continue;
      const [first,last]=[samples[a][n],samples[b][n]];
      if(first.direction[0][0].angleTo(last.direction[0][0])>.62)continue;
      for(let i=a+1;i<b;i++){
        const t=(i-a)/(b-a);
        const hand=rows[i].hands[n];
        if(hand&&(hand.cost<.49||hand.supporting_views>=2))continue;
        samples[i][n]={...first,direction:first.direction.map((bones,k)=>bones.map((direction,m)=>
          direction.clone().lerp(last.direction[k][m],t).normalize()))};
      }
    }
  }
  return samples.map((r,i)=>r.map((sample,n)=>{
    if(!sample)return null;
    const neighbors=samples.slice(Math.max(0,i-3),i+4).map(s=>s[n])
      .filter(s=>s&&s.shape.every((f,j)=>f===sample.shape[j]||f==='?'||sample.shape[j]==='?'));
    if(neighbors.length<4)return null;
    const shape=sample.shape.map((s,k)=>s!=='?'&&neighbors.filter(r=>r.shape[k]===s).length>=4?s:null);
    const pinch=sample.pinch&&neighbors.filter(r=>r.pinch===sample.pinch).length>=4?sample.pinch:null;
    if(!pinch&&shape[0]!=='ring'&&shape.filter(s=>s==='curled').length<2&&!(sample.open&&shape.slice(1).filter(s=>s==='long').length>=3))return null;
    const agreed=sample.orientation&&neighbors.map(n=>n.orientation).filter(q=>q&&q.angleTo(sample.orientation)<.39);
    const orientation=agreed?.length>=4?sample.orientation:null;
    const direction=sample.direction.map((finger,j)=>finger.map((p,segment)=>{
      const agreeing=neighbors.map(s=>s.direction[j][segment]).filter(q=>q.angleTo(p)<.62);
      return agreeing.reduce((sum,q)=>sum.add(q),new Vector3()).normalize();
    }));
    const openings=neighbors.flatMap(n=>n.aperture===null?[]:[n.aperture]).sort((a,b)=>a-b);
    const aperture=sample.aperture!==null&&openings.length>=4?openings[Math.floor(openings.length/2)]:null;
    return {shape,direction,orientation,pinch,aperture,ringArea:sample.ringArea,strength:Math.min(1,neighbors.length/6)};
  }));
}

function discrepancies(rig,clip,plans){
  let errors=0, supported=0, distance=0;
  for(const [i,plan] of plans.entries()){
    if(!plan.some(Boolean)||held(clip.frames[i]))continue;
    pose(rig,clip.frames[i]);
    for(const [n,item] of plan.entries()){
      if(!item)continue;
      const points=rig.hands[n].landmarkBones.map(world);
      const state=digits(points);
      if(item.pinch){
        const gap=points[4].distanceTo(points[item.pinch]);
        supported++;
        if(gap>.031)errors++;
        distance+=5*Math.max(0,gap-.020);
      }
      if(item.aperture!==null){
        const spread=points[4].distanceTo(points[8])/Math.max(.025,points[0].distanceTo(points[9]));
        const difference=Math.abs(spread-item.aperture);
        supported++;
        if(difference>.29)errors++;
        distance+=.54*Math.max(0,difference-.18);
      }
      if(item.orientation){
        const angle=palmFrame(points).angleTo(item.orientation);
        supported++;
        if(angle>.55)errors++;
        distance+=.52*Math.max(0,angle-.32);
      }
      if(item.shape[0]==='ring'){
        const gap=points[4].distanceTo(points[8]);
        const p=points.map(projectImage);
        const area=outlineArea(p)/Math.max(.0015,p[0].distanceToSquared(p[9]));
        const target=Math.min(.11,item.ringArea*.56);
        supported++;
        if(gap>.033||area<target)errors++;
        distance+=6*Math.max(0,gap-.022)+1.5*Math.max(0,target-area);
      }
      for(const [d,expect] of item.shape.entries()) {
        if(!expect||expect==='ring'||(item.pinch&&(d===0||starts[d]+3===item.pinch)))continue;
        supported++;
        const {angle,length,folded,extended}=state[d];
        if(expect==='curled'){
          if(!folded)errors++;
          distance+=Math.max(0,angle-.24)+.5*Math.max(0,length-.76);
        } else if(expect==='arc'){
          const difference=directionError(points,starts[d],item.direction[d]);
          if(difference>.68)errors++;
          distance+=.6*Math.max(0,difference-.27);
        } else {
          const difference=directionError(points,starts[d],item.direction[d]);
          if(!extended||difference>.68)errors++;
          distance+=.6*Math.max(0,.72-angle)+.5*Math.max(0,.73-length)+.38*Math.max(0,difference-.30);
        }
      }
    }
  }
  return {supported,errors,distance};
}

function directionError(points,base,wanted){
  const aim=wanted.reduce((sum,p)=>sum.add(p),new Vector3());
  const shown=points[base+3].clone().sub(points[base]);
  return aim.angleTo(shown);
}

function transfer(rig,clip,plans,amount){
  const output={...clip,frames:clip.frames.slice()};
  for(const [i,plan] of plans.entries()){
    if(!plan.some(Boolean)||held(clip.frames[i]))continue;
    const frame=structuredClone(clip.frames[i]);
    pose(rig,frame);
    for(const [n,item] of plan.entries()){
      const side=sides[n];
      if(!item||!frame[side])continue;
      const actual=rig.hands[n].landmarkBones.map(world);
      const measured=digits(actual);
      const points=actual.map(p=>p.clone().sub(actual[0]));
      const neighbors=plans.slice(Math.max(0,i-3),i+4);
      if(item.orientation){
        const basis=palmFrame(points);
        const angle=basis.angleTo(item.orientation);
        const coverage=neighbors.filter(p=>p[n]?.orientation).length/7;
        if(angle>.44){
          const weight=Math.min(.74,.80/angle,amount*coverage*item.strength);
          const rotation=basis.clone().slerp(item.orientation,weight).multiply(basis.invert());
          points.forEach(p=>p.applyQuaternion(rotation));
        }
      }
      const folded=points.map(p=>p.clone());
      setShape(folded,n,1,false,fold,fan);
      if(item.shape[0]==='ring'){
        const weight=Math.min(1,amount*neighbors.filter(p=>p[n]?.shape[0]==='ring').length/7);
        setShape(points,n,weight,true,fold,fan);
      }
      for(const [j,b] of starts.entries()){
        const shape=item.shape[j];
        if(item.pinch&&(j===0||b+3===item.pinch))continue;
        const strength=Math.min(1,amount*item.strength*neighbors.filter(p=>p[n]?.shape[j]===shape).length/7);
        if(shape==='long'&&(!measured[j].extended||directionError(points,b,item.direction[j])>.50))
          setFinger(points,b,item.direction[j],strength);
        if(shape==='arc'&&directionError(points,b,item.direction[j])>.32)
          setFinger(points,b,item.direction[j],strength);
        if(shape==='curled'&&!measured[j].folded){
          const canonical=[1,2,3].map(k=>folded[b+k].clone().sub(folded[b+k-1]));
          setFinger(points,b,canonical,strength);
        }
      }
      if(item.pinch&&points[4].distanceTo(points[item.pinch])>.023){
        const weight=Math.min(1,amount*neighbors.filter(p=>p[n]?.pinch===item.pinch).length/7);
        const [thumb,tip]=[points[4],points[item.pinch]];
        const together=thumb.clone().lerp(tip,.5);
        for(const end of [4,item.pinch]){
          const root=end-3, chain=points.slice(root,end+1);
          const aim=points[end].clone().lerp(together,.85);
          setFinger(points,root,chainDirections(chain.map(p=>p.clone()),chain,aim),weight);
        }
      }
      if(item.aperture!==null){
        const axis=points[8].clone().sub(points[4]);
        const span=points[0].distanceTo(points[9]);
        const difference=Math.max(-.042,Math.min(.042,item.aperture*span-axis.length()));
        if(Math.abs(difference)>.015&&axis.lengthSq()>.00005){
          const coverage=neighbors.filter(p=>p[n]?.aperture!=null).length/7;
          const weight=Math.min(1,amount*coverage*item.strength);
          for(const end of [4,8]){
            const root=end-3, chain=points.slice(root,end+1);
            const aim=points[end].clone().addScaledVector(axis.clone().normalize(),(end===4?-.48:.48)*difference);
            setFinger(points,root,chainDirections(chain.map(p=>p.clone()),chain,aim),weight);
          }
        }
      }
      const anchor=v(frame[side][0]);
      frame[side]=points.map(p=>p.add(anchor).toArray());
    }
    output.frames[i]=frame;
  }
  return output;
}

const [input,source,destination,report]=process.argv.slice(2);
const load=async p=>JSON.parse(await readFile(p,'utf8'));
const base=validateLandmarks(await load(input)), {rows,source_sha256,protected:protectedFrames=[]}=await load(source);
if(base.frames.length!==rows.length)throw new Error('Mismatched original and replay');
const rig=await previewRig(base), plan=targets(rows);
for(const index of protectedFrames)plan[index]=[null,null];
const before=discrepancies(rig,base,plan);
let best={after:before,clip:base};
const trials=[];
if(before.errors>=8){
  for(const amount of [1.18,.93,.69,.52]){
    const clip=transfer(rig,base,plan,amount);
    const after=discrepancies(rig,clip,plan);
    const row={amount,after};
    trials.push(row);
    if(after.distance>=best.after.distance*.94||after.errors>before.errors+2)continue;
    const physics=await auditPhysics(clip,rig,dense);
    row.physics=physics;
    if(physics.passed)best={clip,physics,after,amount};
  }
}
if(best.amount)await writeFile(destination,JSON.stringify(best.clip));
await writeFile(report,JSON.stringify({before,after:best.after,amount:best.amount,physics:best.physics,source_sha256,trials}));
