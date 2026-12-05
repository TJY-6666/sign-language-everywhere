import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { applyLandmarkPose, blendLandmarks, validateLandmarks } from '../extension/avatar/landmarks.js';
import { measurePosePhysics, physicalIssues } from './bim-pose-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

export const sides = ['left','right'];
export const world = node => node.getWorldPosition(new Vector3());

export function pose(rig, frame) {
  const { pitch=0, yaw=0, roll=0 } = frame.head ?? {};
  rig.head.rotation.set(pitch,yaw,roll,'ZXY');
  rig.head.userData.cheekPuff = frame.cheekPuff ?? 0;
  applyLandmarkPose(rig.joints, rig.hands, frame);
}

export function continuityCost(a, b, fraction = 1) {
  const wrist = a.wrist.distanceTo(b.wrist) / (.15*fraction);
  const elbow = a.elbow.distanceTo(b.elbow) / (.12*fraction);
  const turn = a.wrist.clone().sub(a.elbow).angleTo(b.wrist.clone().sub(b.elbow)) / (.82*fraction);
  return Math.max(wrist, elbow, turn);
}

export async function auditPhysics(clip, rig, { samplesPerFrame=4, meshStride=3 } = {}) {
  validateLandmarks(clip);
  rig ??= await previewRig(clip);
  const issues = {};
  const total = (clip.frames.length-1)*samplesPerFrame+1;
  const previous = {};
  const record = (side, issue, tick, depth) => {
    const key = `${side}:${issue}`;
    const row = issues[key] ??= { side, issue, samples:0, ranges:[], worst:0 };
    const last = row.ranges.at(-1);
    const time = +(tick / (clip.fps*samplesPerFrame)).toFixed(4);
    if (last?.[1] === tick-1) { last[1] = tick; last[3] = time; }
    else row.ranges.push([tick,tick,time,time]);
    row.samples++;
    if (depth > row.worst) { row.worst = depth; row.worstAtSeconds = time; }
  };
  for (let tick=0; tick<total; tick++) {
    const index = Math.floor(tick/samplesPerFrame), mix = (tick%samplesPerFrame)/samplesPerFrame;
    const frame = mix ? blendLandmarks(clip.frames[index],clip.frames[index+1],mix) : clip.frames[index];
    pose(rig, frame);
    for (const side of sides) {
      const current = measurePosePhysics(rig, side, meshStride);
      for (const issue of physicalIssues(current, clip.armScale)) {
        record(side,issue,tick,current.depth[issue] ?? (issue === 'elbow' ? 22-current.elbowDegrees : issue === 'wrist' ? current.wristDegrees-114 : 1));
      }
      if (previous[side]) {
        const jump = continuityCost(previous[side],current,1/samplesPerFrame);
        if (jump > 1) record(side,'continuity',tick,jump);
      }
      previous[side] = current;
    }
  }
  return { passed:Object.keys(issues).length===0, samples:total, checks:Object.values(issues) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  const dense=args[0]==='--dense';
  const options=dense?{samplesPerFrame:8,meshStride:1}:undefined;
  for (const file of dense?args.slice(1):args) {
    const result = await auditPhysics(JSON.parse(await readFile(file,'utf8')),undefined,options);
    console.log(JSON.stringify({ file, ...result }));
  }
}
