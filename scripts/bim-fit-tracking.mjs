import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { blendLandmarks, validateLandmarks } from '../extension/avatar/landmarks.js';
import { blendBone } from './join-bim-clips.mjs';
import { auditPhysics, continuityCost, pose, sides, world } from './check-bim-physics.mjs';
import { measurePosePhysics, physicalIssues } from './bim-pose-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const v = point=>new Vector3(...point);
const jointsOf = (k)=>[k,k+2,k+4];
const protectedFrame = frame=>frame.contact || frame.cheekContact || frame.approach;
const measured = (frame, side)=>Boolean(frame[side]) && (frame[`${side}TrackingWeight`] ?? 1)>0;
const parent = (digit)=>digit % 4 === 1 ? 0 : digit-1;
const bone = (hand,digit)=>v(hand[digit]).sub(v(hand[parent(digit)]));

function sameHand(a,b) {
  const palm = hand=>v(hand[9]).sub(v(hand[0]));
  return palm(a).length()>.001 && palm(b).length()>.001 && palm(a).angleTo(palm(b))<.40 &&
    [4,8,12,16,20].every(j=>bone(a,j).length()>.001 && bone(b,j).length()>.001 && bone(a,j).angleTo(bone(b,j))<.68);
}

export function reconnectTracking(frames,side,first,last, observations = []) {
  const key = `${side}TrackingWeight`;
  const intent = frames.map(frame=>measured(frame,side));
  const edits = [];
  for (let i=Math.max(1,first);i<=Math.min(last,frames.length-1);i++) {
    if (intent[i-1] && !intent[i]) {
      const stop = intent.indexOf(true,i);
      if (stop>i && stop-i<=2 && stop<=last && !frames.slice(i,stop).some(protectedFrame) &&
          sameHand(frames[i-1][side],frames[stop][side]) &&
          (!observations.length || [i-1,stop].every(j=>observations[j]?.cost<=.48))) {
        const a = frames[i-1][side], b = frames[stop][side];
        const wrist = side==='left'?4:5;
        for (let j=i;j<stop;j++) {
          const t = (j-i+1)/(stop-i+1), hand = [[...frames[j].pose[wrist]]];
          for (let digit=1;digit<=20;digit++) {
            hand[digit]=v(hand[parent(digit)]).add(blendBone(bone(a,digit),bone(b,digit),t)).toArray();
          }
          frames[j][side]=hand;
          frames[j][key]=Math.min(frames[i-1][key]??1,frames[stop][key]??1);
          intent[j]=true;
          edits.push(j);
        }
      }
    }
  }
  for (let i=Math.max(1,first);i<=Math.min(last,frames.length-1);i++) {
    if (intent[i-1]===intent[i]) continue;
    const on = intent[i], missing = on ? i-1 : i;
    if (missing>=first && missing<=last && !protectedFrame(frames[missing])) {
      frames[missing][key]=0;
      edits.push(missing);
    }
    for (let j=0;j<2;j++) {
      const index = on ? i+j : i-1-j;
      if (index<first || index>last || !intent[index] || protectedFrame(frames[index])) continue;
      frames[index][key]=Math.min(frames[index][key]??1,[.44,.79][j]);
      edits.push(index);
    }
  }
  return [...new Set(edits)].sort((a,b)=>a-b);
}

function intervals(checks, ticks) {
  return sides.flatMap((side,k)=>{
    const active = checks.filter(r=>r.side===side && r.issue==='continuity')
      .flatMap(r=>r.ranges.map(([a,b])=>[Math.floor((a-1)/ticks),Math.ceil(b/ticks)]))
      .sort((a,b)=>a[0]-b[0]);
    const merged=[];
    for (const [a,b] of active) {
      const last=merged.at(-1);
      if (last && a<=last.end+2) last.end=Math.max(b,last.end);
      else merged.push({k,begin:a,end:b});
    }
    return merged;
  });
}

const mixFrame=(frames,i,t)=>t ? blendLandmarks(frames[i],frames[i+1],t) : frames[i];

export async function repairTracking(clip, rows) {
  validateLandmarks(clip);
  const rig = await previewRig(clip), original = structuredClone(clip.frames);
  const dense = {samplesPerFrame:8,meshStride:2};
  const before = await auditPhysics(clip,rig,dense);
  const timings = intervals(before.checks,dense.samplesPerFrame);
  const state = (frame)=>{
    pose(rig,frame);
    return ['L','R'].map(name=>['Shoulder','Elbow','Wrist'].map(j=>world(rig.joints.get(`${name}_${j}`))));
  };
  const confirmed = original.map(state);
  const patched = [];
  const diagnostics = [];

  function propose({k,begin,end},retry) {
    const side = sides[k];
    const start=Math.max(0,begin-(retry?4:3)), finish=Math.min(clip.frames.length-1,end+(retry?4:3));
    if (finish-start<2) return;
    const existing = clip.frames.slice(start,finish+1);
    const padBefore = clip.frames[start-1], padAfter = clip.frames[finish+1];
    const nearby = existing.map(state);
    const pairChanges = existing.some(f=>f.imageFit?.hands) && existing.some(f=>!f.imageFit?.hands);
    const touched = pairChanges ? [0,1] : [k];
    const rate = retry ? dense.samplesPerFrame : 2;

    function grade(trial) {
      const frames=[padBefore,...trial,padAfter].filter(Boolean);
      let hard=0, jumps=0, cost=0, last=[];
      for (let tick=0;tick<=(frames.length-1)*rate;tick++) {
        const i=Math.floor(tick/rate),mix=(tick%rate)/rate;
        pose(rig,mixFrame(frames,i,mix));
        const next=sides.map(name=>measurePosePhysics(rig,name,12));
        for (const j of [0,1]) {
          hard+=physicalIssues(next[j],clip.armScale).length;
          if (last[j]) {
            const speed=continuityCost(last[j],next[j],1/rate);
            if (speed>.99) jumps++;
            cost+=.004*Math.max(0,speed-.56)**2;
          }
          const index=start+i-Number(Boolean(padBefore));
          if (!mix && index>=start && index<=finish) {
            const [,elbow,wrist]=confirmed[index][j];
            cost+=next[j].wrist.distanceToSquared(wrist)+.42*next[j].elbow.distanceToSquared(elbow);
          }
        }
        last=next;
      }
      return [hard,jumps,cost];
    }
    const better=(a,b)=>a[0]<b[0] || a[0]===b[0] && (a[1]<b[1] || a[1]===b[1] && a[2]<b[2]);
    let chosen=existing, score=grade(existing), changedTrack=[];
    const guide = structuredClone(clip.frames);
    const byHand = rows.map(row=>row.hands?.[k]);
    const candidates = reconnectTracking(guide,side,start,finish,byHand);
    const base = guide.slice(start,finish+1);

    for (const strategy of ['tracking','local','arc']) {
      for (const strength of strategy==='tracking' ? [0] : [ .40,.68,1 ]) {
        for (const width of strategy==='local' ? [1,2,3] : [0]) {
          const trial=base.map((f,j)=>{
            if (protectedFrame(f) || !strength || j===0 || j===base.length-1) return f;
            const frame=structuredClone(f);
            const weight=strength*Math.min(1,j/2,(base.length-1-j)/2);
            if (pairChanges) delete frame.imageFit?.hands;
            else if (frame.imageFit?.hands) return f;
            for (const hand of touched) {
              const name=sides[hand], indices=jointsOf(hand), anchor=v(frame.pose[indices[0]]);
              for (const [n,index] of indices.slice(1).entries()) {
                const direction = row=>row[hand][n+1].clone().sub(row[hand][n]);
                const old=direction(nearby[j]);
                const fraction=j/(base.length-1);
                let next;
                if (strategy==='arc') next=blendBone(direction(nearby[0]),direction(nearby.at(-1)),fraction);
                else {
                  next=new Vector3();
                  for(let step=Math.max(0,j-width);step<=Math.min(base.length-1,j+width);step++) {
                    next.addScaledVector(direction(nearby[step]),width+1-Math.abs(step-j));
                  }
                  if(next.lengthSq()<1e-8) next.copy(old);
                  next.setLength(old.length());
                }
                anchor.add(blendBone(old,next,weight));
                frame.pose[index]=anchor.toArray();
              }
              if(frame[name]) {
                const shift=anchor.clone().sub(v(frame[name][0]));
                frame[name]=frame[name].map(point=>v(point).add(shift).toArray());
              }
              for(const key of ['wrists','elbows','eyes']) if(frame.imageFit?.[key]) delete frame.imageFit[key][name];
            }
            return frame;
          });
          const result=grade(trial);
          if (better(result,score)) [chosen,score,changedTrack]=[trial,result,candidates];
        }
      }
    }
    if (chosen===existing) return;
    clip.frames.splice(start,existing.length,...chosen);
    patched.push({side,first:start,last:finish,trackingFrames:changedTrack});
  }

  let after=before;
  for(let pass=0;pass<4;pass++) {
    const pending=intervals(after.checks,dense.samplesPerFrame);
    if (!pending.length) break;
    const count=patched.length;
    for(const span of pending) propose(span,Boolean(pass));
    after=await auditPhysics(clip,rig,dense);
    diagnostics.push({pass:pass+1,physicalChecks:after.checks.map(({side,issue,samples})=>({side,issue,samples}))});
    if(patched.length===count)break;
  }
  return { before,after,patched,diagnostics,beforeAlertWindows:timings,
    samplesPerSecond:clip.fps*dense.samplesPerFrame };
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [input,observations,output,report] = process.argv.slice(2);
  const read=async file=>JSON.parse(await fs.readFile(file,'utf8'));
  const [clip,{rows}]=await Promise.all([read(input),read(observations)]);
  if (rows.length!==clip.frames.length) throw new Error('Source and clip frame counts differ');
  const result=await repairTracking(clip,rows);
  await fs.writeFile(output,JSON.stringify(validateLandmarks(clip))+'\n');
  await fs.writeFile(report,JSON.stringify(result,null,2)+'\n');
}
