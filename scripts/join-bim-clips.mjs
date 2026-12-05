// node scripts/join-bim-clips.mjs output.json first.json second.json [...]
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Quaternion, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { blendLandmarks, directionFrame, validateLandmarks } from '../extension/avatar/landmarks.js';

const asVector = p => new Vector3(...p);
const delta = (points, index, parent) => asVector(points[index]).sub(asVector(points[parent]));
const radians = degrees => degrees * Math.PI / 180;
const palm = points => directionFrame(delta(points, 5, 17), delta(points, 9, 0));
const handParent = i => i % 4 === 1 ? 0 : i - 1;
// The renderer skips zero-length directions, which can occur in older captures.
const angleBetween = (a, b) => Math.min(a.lengthSq(), b.lengthSq()) < 1e-10 ? 0 : a.angleTo(b);

// Compare the directions the avatar actually uses, independently of signer scale.
// The tolerances are adjustable playback heuristics, measured per 20-fps step.
function stepsAcross(a, b) {
  const steps = [1];
  for (let i = 2; i < 6; i++) {
    steps.push(angleBetween(delta(a.pose, i, i - 2), delta(b.pose, i, i - 2)) / radians(18));
  }
  for (const side of ['left', 'right']) {
    const first = a[side];
    const last = b[side];
    const key = side + 'TrackingWeight';
    steps.push(Math.abs((a[key] ?? Number(!!first)) - (b[key] ?? Number(!!last))) / .3);
    if (!first || !last) continue;
    steps.push(palm(first).angleTo(palm(last)) / radians(20));
    for (let i = 1; i < 21; i++) {
      const parent = handParent(i);
      steps.push(angleBetween(delta(first, i, parent), delta(last, i, parent)) / radians(25));
    }
  }
  for (const axis of ['pitch', 'roll', 'yaw']) {
    steps.push(Math.abs((a.head?.[axis] ?? 0) - (b.head?.[axis] ?? 0)) / radians(12));
  }
  for (const field of ['eyesClosed', 'browFurrow', 'mouthOpen', 'tongueOut', 'cheekPuff']) {
    steps.push(Math.abs((a[field] ?? 0) - (b[field] ?? 0)) / .35);
  }
  // Contact and non-contact approach constraints both move the wrist via IK.
  const markA = a.approach ?? a.contact ?? a.cheekContact;
  const markB = b.approach ?? b.contact ?? b.cheekContact;
  const sameTarget = ['left', 'right', 'side', 'point', 'target'].every(key => markA?.[key] === markB?.[key]);
  const weightA = markA?.weight ?? 0;
  const weightB = markB?.weight ?? 0;
  steps.push((sameTarget ? Math.abs(weightA - weightB) : Math.max(weightA, weightB)) / .3);
  steps.push(Math.abs((markA?.nearNose ?? 0) - (markB?.nearNose ?? 0)) / .3);
  return Math.ceil(Math.max(...steps));
}

// Interpolate bone directions and lengths separately so opposite poses do not
// collapse the hand or elbow to a single point halfway through a transition.
export function blendBone(a, b, t) {
  const la = a.length();
  const lb = b.length();
  if (Math.min(la, lb) < 1e-7) return a.lerp(b, t);
  a.normalize();
  const turn = new Quaternion().setFromUnitVectors(a, b.normalize());
  return a.applyQuaternion(new Quaternion().slerp(turn, t)).multiplyScalar(la + (lb - la) * t);
}

function transitionFrame(a, b, t) {
  const frame = blendLandmarks(a, b, t);
  // Source anchors belong to their signs. Fade the original constraint at each
  // edge; an approach keeps its distance and never turns into a touch marker.
  const edge = t < .5 ? a : b;
  const influence = Math.abs(1 - 2 * t);
  for (const field of ['contact', 'cheekContact', 'approach']) {
    delete frame[field];
    if (edge[field] && influence > 0) {
      frame[field] = {...edge[field], weight: edge[field].weight * influence};
    }
  }
  for (let i = 2; i < 6; i++) {
    const parent = i - 2;
    const direction = blendBone(delta(a.pose, i, parent), delta(b.pose, i, parent), t);
    frame.pose[i] = asVector(frame.pose[parent]).add(direction).toArray();
  }
  for (const [side, wrist] of [['left', 4], ['right', 5]]) {
    const first = a[side] ?? b[side];
    const last = b[side] ?? a[side];
    if (!first) continue;
    const basisA = palm(first);
    const basisB = palm(last);
    const basis = basisA.clone().slerp(basisB, t);
    basisA.invert();
    basisB.invert();
    const points = [[...frame.pose[wrist]]];
    for (let i = 1; i < 21; i++) {
      const parent = handParent(i);
      const pa = delta(first, i, parent).applyQuaternion(basisA);
      const pb = delta(last, i, parent).applyQuaternion(basisB);
      const direction = blendBone(pa, pb, t).applyQuaternion(basis);
      points.push(asVector(points[parent]).add(direction).toArray());
    }
    frame[side] = points;
    const key = side + 'TrackingWeight';
    const w0 = a[key] ?? Number(!!a[side]);
    const w1 = b[key] ?? Number(!!b[side]);
    if (w0 !== 1 || w1 !== 1) frame[key] = w0 + (w1 - w0) * t;
  }
  return frame;
}

export function joinBimClips(clips) {
  if (clips.length < 2) throw new Error('Provide at least two clips.');
  clips.forEach(validateLandmarks);
  const scale = clips[0].armScale ?? [1, 1];
  const frames = [], joins = [], segments = [];
  for (const clip of clips) {
    if (!(clip.armScale ?? [1, 1]).every((value, index) => value === scale[index])) {
      throw new Error('The avatar supports only one arm scale per output. Match the source rigs first.');
    }
    if (frames.length) {
      const a = frames.at(-1), b = clip.frames[0];
      const steps = stepsAcross(a, b);
      joins.push({afterFrame: frames.length - 1, transitionFrames: steps - 1});
      for (let i = 1; i < steps; i++) frames.push(transitionFrame(a, b, i / steps));
    }
    segments.push({gloss: clip.gloss, source: clip.source, start: frames.length, length: clip.frames.length});
    // Deliberately keep all source samples, including identical poses and holds.
    frames.push(...clip.frames);
  }
  const joined = {format:'landmarks-v1', fps:20, reviewStatus:'unreviewed_preview', frames, segments, joins};
  if (clips[0].armScale) joined.armScale = scale;
  if (frames.length > 301) throw new Error('Sequence exceeds the current player limit of 301 frames.');
  return validateLandmarks(joined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, ...inputs] = process.argv.slice(2);
  if (!output || inputs.length < 2) throw new Error('Usage: node scripts/join-bim-clips.mjs OUTPUT.json A.json B.json [...]');
  const clips = await Promise.all(inputs.map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const joined = joinBimClips(clips);
  await writeFile(output, JSON.stringify(joined) + '\n', {flag:'wx'});
  console.log(JSON.stringify({output, frames:joined.frames.length, segments:joined.segments, joins:joined.joins}));
}
