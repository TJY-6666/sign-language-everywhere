import { Vector2, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { pathToFileURL } from 'node:url';
import { directionFrame, setWristPosition, validateLandmarks } from '../extension/avatar/landmarks.js';
import { projectImage, shoulderHeight, viewDistance, viewHeight } from '../extension/avatar/image-fit.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';
import { blendBone } from './join-bim-clips.mjs';

const names = ['L', 'R'];
const digits = [5, 9, 13, 17];
const dense = { samplesPerFrame: 8, meshStride: 1 };
const spatial = xyz => new Vector3(...xyz);
const screen = ([x,y]) => new Vector2(x,y+shoulderHeight-viewHeight);
const average = values => values.reduce((sum,x)=>sum+x,0)/values.length;
const protectedPose = frame => frame.contact || frame.approach || frame.cheekContact;

function palm(points) {
  return directionFrame(points[5].clone().sub(points[17]),points[9].clone().sub(points[0]));
}

export function chainDirections(chain, rest, goal) {
  const lengths = rest.slice(1).map((p,j)=>p.distanceTo(rest[j]));
  const root = rest[0];
  const reach = lengths.reduce((sum,x)=>sum+x,0)-.0002;
  const end = goal.clone().sub(root).clampLength(0,reach).add(root);
  for(let pass=0;pass<18;pass++) {
    chain[3].copy(end);
    for(let j=2;j>=0;j--) chain[j].sub(chain[j+1]).setLength(lengths[j]).add(chain[j+1]);
    chain[0].copy(root);
    for(let j=1;j<=3;j++) chain[j].sub(chain[j-1]).setLength(lengths[j-1]).add(chain[j-1]);
    if(chain[3].distanceTo(end)<.00015) break;
  }
  return chain.slice(1).map((point,j)=>point.clone().sub(chain[j]));
}

export function setFinger(hand,base,directions,weight) {
  const original = hand.slice(base,base+4);
  for(let j=0;j<3;j++) {
    const bone = original[j+1].clone().sub(original[j]);
    hand[base+j+1] = hand[base+j].clone().add(blendBone(bone,directions[j].clone().setLength(bone.length()),weight));
  }
}

export function setShape(hand,side,weight,ring,fold_angles,fold_fan) {
  const q = palm(hand), inverse = q.clone().invert();
  const rest = hand.map(p=>p.clone().sub(hand[0]).applyQuaternion(inverse));
  const local = ([x,y,z])=>new Vector3(x,y,side?z:-z);
  const fromLocal = dirs=>dirs.map(p=>p.applyQuaternion(q));
  if(ring) {
    const meeting = [.061,.103,.028];
    const thumb = [[.025,.037,.021],[.055,.052,.024],[.074,.077,.028],meeting].map(local);
    const index = [[.021,.090,.007],[.031,.129,.015],[.050,.122,.024],meeting].map(local);
    const thumbGoal = local(meeting).add(new Vector3(.002,-.004,0));
    const indexGoal = local(meeting).add(new Vector3(-.002,.004,0));
    setFinger(hand,1,fromLocal(chainDirections(thumb,rest.slice(1,5),thumbGoal)),weight);
    setFinger(hand,5,fromLocal(chainDirections(index,rest.slice(5,9),indexGoal)),weight);
  } else {
    for(const [j,base] of digits.entries()) {
      const dirs = fold_angles[j].map((angle,k)=>{
        const x=fold_fan[k], yz=Math.sqrt(1-x*x);
        return local([x,yz*Math.cos(angle),yz*Math.sin(angle)]);
      });
      setFinger(hand,base,fromLocal(dirs),weight);
    }
    const thumb = [[.025,.037,.021],[.036,.060,.043],[.021,.080,.064],[.002,.084,.068]].map(local);
    setFinger(hand,1,fromLocal(chainDirections(thumb,rest.slice(1,5),thumb[3].clone())),weight);
  }
}

function center(points,ring) {
  if(ring) return points[4].clone().lerp(points[8],.5);
  const indices = [5,6,9,10,13,14,17,18];
  return indices.reduce((sum,i)=>sum.add(points[i]),new Vector3()).multiplyScalar(1/indices.length);
}

function difference(points,ring) {
  return ring ? Math.abs(points[4].distanceTo(points[8])-.009)
    : Math.max(0,Math.max(...digits.map(i=>points[i].distanceTo(points[i+3])))-.061);
}

function ringArea(points) {
  const outline = [2,3,4,8,7,6,5].map(i=>projectImage(points[i]));
  return Math.abs(outline.reduce((area,p,i)=>area+p.cross(outline[(i+1)%outline.length]),0))/2;
}

function introducePhysics(before, after) {
  return after.checks.some(row=>{
    const old = before.checks.find(x=>x.side===row.side&&x.issue===row.issue);
    return !old || row.worst>old.worst+1e-5 || row.ranges.some(([a,b])=>
      !old.ranges.some(([c,d])=>a>=c&&b<=d));
  });
}

async function fitPairedMotion({clip,plans,fold_angles,fold_fan}) {
  validateLandmarks(clip);
  const rig = await previewRig(clip), {hands,joints} = rig;
  const arm = (n,part)=>world(joints.get(names[n]+'_'+part));
  const drawn = n=>hands[n].landmarkBones.map(world);
  const report = [], occupied = new Set();
  let audit = await auditPhysics(clip,rig,dense);
  for(const plan of plans) {
    const {mode,focus} = plan, ring=mode==='ring';
    const usable = (n,index)=>{
      const frame=clip.frames[index], side=sides[n];
      return !!frame[side]&&(frame[side+'TrackingWeight']??1)>=.75;
    };
    const active = plan.targets.filter(t=>usable(0,t.index)&&usable(1,t.index));
    const frames = [active[0]?.index??plan.targets[0].index,active.at(-1)?.index??plan.targets.at(-1).index];
    const reject = (reason,details)=>report.push({mode,frames,focus,accepted:false,reason,...details});
    if(frames[1]-frames[0]<7||focus<frames[0]||focus>frames[1]) {
      reject('no tracked endpoints around the approach');
      continue;
    }
    const targets = plan.targets.filter(t=>t.index>=frames[0]&&t.index<=frames[1])
      .map(t=>({...t,weight:Math.min(t.weight,(t.index-frames[0]+1)/4,(frames[1]-t.index+1)/4)}));
    if(targets.some(({index})=>occupied.has(index)||protectedPose(clip.frames[index]))) {
      reject('existing contact or another paired repair');
      continue;
    }
    const snapshot = new Map(targets.map(({index})=>{
      const frame=clip.frames[index];
      pose(rig,frame);
      return [index,sides.map((side,n)=>{
        const worldPoints=drawn(n), wrist=arm(n,'Wrist');
        return {worldPoints,local:worldPoints.map(p=>p.clone().sub(wrist)),
          q:palm(worldPoints), tracked:!!frame[side],weight:frame[side+'TrackingWeight']??1};
      })];
    }));
    function sample(side,index,select) {
      const observed = plan.observed[side].filter(i=>{
        const frame=snapshot.get(i)?.[side];
        return frame?.tracked && frame.weight>=.79 && select(i);
      });
      return observed.sort((a,b)=>Math.abs(a-index)-Math.abs(b-index))[0];
    }
    function fit(target,option) {
      const {index}=target, frame=clip.frames[index];
      const weight=option.fade ? Math.min(target.weight,(index-frames[0])/option.fade,(frames[1]-index)/option.fade)
        : target.weight;
      pose(rig,frame);
      const updated=structuredClone(frame), pair=snapshot.get(index);
      const goal=target.xy.map(screen);
      if(ring&&goal[0].x-goal[1].x<.032) {
        const mid=(goal[0].x+goal[1].x)/2;
        goal[0].x=mid+.016;
        goal[1].x=mid-.016;
      }
      for(const [n,side] of sides.entries()) {
        if(!weight) break;
        const seen=pair[n], missing=!seen.tracked || seen.weight<.75;
        let a=sample(n,index,j=>j<=index), b=sample(n,index,j=>j>=index);
        if(missing&&!ring&&(a===undefined||b===undefined||b-a>6)) {
          // The paired source path already spans this gap. Orient the fist using the nearby avatar wrists.
          a=targets.findLast(t=>t.index<index&&usable(n,t.index))?.index;
          b=targets.find(t=>t.index>index&&usable(n,t.index))?.index;
        }
        if(missing&&(a===undefined||b===undefined||b-a>6)) return null;
        let shape=seen.local.map(p=>p.clone());
        if(a!==undefined&&b!==undefined&&a!==b&&b-a<=10&&(missing||!target.observed[n])) {
          const first=snapshot.get(a)[n], last=snapshot.get(b)[n];
          const q=first.q.clone().slerp(last.q,(index-a)/(b-a));
          const source=missing ? (index-a<=b-index?first:last) : seen;
          const turn=(missing?q:seen.q.clone().slerp(q,weight)).multiply(source.q.clone().invert());
          shape=source.local.map(p=>p.clone().applyQuaternion(turn));
        }
        setShape(shape,n,weight,ring,fold_angles,fold_fan);
        const previous=center(seen.worldPoints,ring);
        const screenPoint=projectImage(previous).lerp(goal[n],weight*option.route);
        const depth=previous.z+option.depth*weight;
        const scale=(viewDistance-depth)/viewDistance;
        const destination=new Vector3(screenPoint.x*scale,viewHeight+screenPoint.y*scale,depth)
          .sub(center(shape,ring));
        setWristPosition(joints,names[n],n?-1:1,destination);
        const offset=arm(n,'Shoulder').sub(spatial(updated.pose[n]));
        const wrist=arm(n,'Wrist');
        updated.pose[n+2]=arm(n,'Elbow').sub(offset).toArray();
        updated.pose[n+4]=wrist.clone().sub(offset).toArray();
        updated[side]=shape.map(p=>p.clone().add(wrist).sub(offset).toArray());
        delete updated[side+'TrackingWeight'];
        if(updated.imageFit) {
          delete updated.imageFit.hands;
          for(const key of ['wrists','elbows','eyes','palms']) delete updated.imageFit[key]?.[side];
        }
      }
      pose(rig,updated);
      const actual=[drawn(0),drawn(1)], old=pair.map(p=>p.worldPoints);
      const route = ps=>average(ps.map((p,n)=>projectImage(center(p,ring)).distanceTo(goal[n])));
      const shape = ps=>average(ps.map(p=>difference(p,ring)));
      return {index,updated,routeBefore:route(old),routeAfter:route(actual),shapeBefore:shape(old),
        shapeAfter:shape(actual),opening:ring?Math.min(...actual.map(ringArea)):null};
    }

    const variants=[], attempts=[];
    for(const option of [{route:1,depth:0},{route:1,depth:-.028},{route:.82,depth:.025},
                          {route:1,depth:-.028,fade:7}]) {
      const corrections = targets.map(target=>fit(target,option));
      if(corrections.some(change=>!change)) {
        attempts.push({missing:targets.filter((_,i)=>!corrections[i]).map(t=>t.index)});
        continue;
      }
      const core=corrections.filter((_,i)=>targets[i].weight===1);
      const scores=Object.fromEntries(['routeBefore','routeAfter','shapeBefore','shapeAfter']
        .map(key=>[key,average(core.map(c=>c[key]))]));
      const improvesRoute=scores.routeBefore-scores.routeAfter>=.012&&scores.routeAfter<=.80*scores.routeBefore;
      const improvesShape=scores.shapeBefore-scores.shapeAfter>=(ring?.005:.010)&&scores.shapeAfter<=.73*scores.shapeBefore;
      if(!(improvesRoute||improvesShape)||scores.routeAfter>scores.routeBefore+.006||
          scores.shapeAfter>scores.shapeBefore+.002||
          ring&&core.some(c=>c.opening<.0007)) {
        attempts.push({scores,projectionRejected:true});
        continue;
      }
      const proposed={...clip,frames:clip.frames.slice()};
      for(const change of corrections) proposed.frames[change.index]=change.updated;
      const next=await auditPhysics(proposed,rig,dense);
      if(!introducePhysics(audit,next)) variants.push({proposed,next,scores,option});
      else attempts.push({scores,checks:next.checks});
    }
    if(!variants.length) {
      reject('source projection or physics gate',{attempts});
      continue;
    }
    variants.sort((a,b)=>(a.scores.routeAfter+a.scores.shapeAfter)-(b.scores.routeAfter+b.scores.shapeAfter));
    const {proposed,next,scores}=variants[0];
    clip=proposed;
    audit=next;
    targets.forEach(t=>occupied.add(t.index));
    report.push({mode,frames,focus,accepted:true,...scores,physicsPassed:next.passed});
  }
  return { clip:validateLandmarks(clip),report };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const input=[];
  for await(const part of process.stdin) input.push(part);
  console.log(JSON.stringify(await fitPairedMotion(JSON.parse(Buffer.concat(input)))));
}
