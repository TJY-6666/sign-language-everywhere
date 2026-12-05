import { readFile, writeFile } from 'node:fs/promises';
import { Vector3 } from '../extension/avatar/vendor/three.module.js';
import { projectImage } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { auditPhysics, pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

const [input, output, report] = process.argv.slice(2);
const clip = validateLandmarks(JSON.parse(await readFile(input, 'utf8')));
const rig = await previewRig(clip);
const dense = { samplesPerFrame: 8, meshStride: 1 };
const before = await auditPhysics(clip, rig, dense);
const joints = ['L', 'R'].map(name => ['Elbow', 'Wrist'].map(part => rig.joints.get(name + '_' + part)));
const allowed = issue => issue.issue === 'wrist' || issue.issue === 'continuity';
const wristSamples = result => result.checks.filter(issue => issue.issue === 'wrist')
  .reduce((sum, issue) => sum + issue.samples, 0);

const weights = sides.map(side => {
  const issue = before.checks.find(item => item.side === side && item.issue === 'wrist');
  const affected = new Map();
  if (!issue || issue.samples > 24 || issue.worst > 8) return affected;
  for (const [start, end] of issue.ranges) {
    const first = Math.floor(start / dense.samplesPerFrame);
    const last = Math.ceil(end / dense.samplesPerFrame);
    for (let i = Math.max(0, first - 2); i <= Math.min(clip.frames.length - 1, last + 2); i++) {
      const distance = Math.max(0, first - i, i - last);
      affected.set(i, Math.max(affected.get(i) ?? 0, 1 - distance / 3));
    }
  }
  return affected;
});

let selected = { clip, physics: before };
const limits = before.checks.every(allowed) && weights.some(side => side.size) ? [109, 106, 103] : [];
for (const limit of limits) {
  const frames = clip.frames.map((frame, i) => {
    if (!weights.some(side => side.has(i)) || frame.contact || frame.approach || frame.cheekContact
        || frame.imageFit?.hands) return frame;
    const adjusted = structuredClone(frame);
    pose(rig, frame);
    for (const [n, side] of sides.entries()) {
      const weight = weights[n].get(i);
      if (!weight || !frame[side] || (frame[side + 'TrackingWeight'] ?? 1) < .7
          || frame.imageFit?.eyes?.[side]) continue;
      const [elbow, wrist] = joints[n].map(world);
      const forearm = wrist.clone().sub(elbow);
      const markers = rig.hands[n].landmarkBones.map(world);
      const palm = markers[9].clone().sub(wrist);
      const degrees = palm.angleTo(forearm) * 180 / Math.PI;
      const rotation = Math.min(18, Math.max(0, degrees - limit)) * Math.PI / 180 * weight;
      const axis = palm.cross(forearm).normalize();
      if (!rotation || axis.lengthSq() < .8) continue;
      const points = markers.map(point => point.clone().sub(wrist).applyAxisAngle(axis, rotation));
      if (points.some((point, j) => projectImage(point.clone().add(wrist))
        .distanceTo(projectImage(markers[j])) > .045)) continue;
      const anchor = new Vector3(...frame[side][0]);
      adjusted[side] = points.map(point => point.add(anchor).toArray());
      if (adjusted.imageFit?.palms) delete adjusted.imageFit.palms[side];
    }
    return adjusted;
  });
  const candidate = { ...clip, frames };
  const physics = await auditPhysics(candidate, rig, dense);
  if (physics.checks.every(allowed) && wristSamples(physics) < wristSamples(selected.physics)) {
    selected = { clip: candidate, physics };
    if (wristSamples(physics) === 0) break;
  }
}
await writeFile(output, JSON.stringify(selected.clip));
await writeFile(report, JSON.stringify({ before, after: selected.physics }, null, 2));
