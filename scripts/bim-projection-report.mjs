import assert from 'node:assert/strict';
import * as T from '../extension/avatar/vendor/three.module.js';
import { applyLandmarkPose, validateLandmarks } from '../extension/avatar/landmarks.js';
import { closestProjectedPair, imagePoints, palmRatio, projectImage, shoulderHeight, viewHeight } from '../extension/avatar/image-fit.js';
import { previewRig } from './bim-preview-rig.mjs';

const buffered = [];
for await (const part of process.stdin) buffered.push(part);
const { clip, baseline, evidence } = JSON.parse(Buffer.concat(buffered));
validateLandmarks(clip);
assert.equal(baseline.length, clip.frames.length);
assert.equal(evidence.length, clip.frames.length);
const { head, joints, hands } = await previewRig(clip);
const sides = ['left', 'right'];
const fingers = [5, 9, 13, 17];
const names = ['L', 'R'];
const travelWindow = Math.round(clip.fps / 4);

function measure(frame, visual) {
  head.rotation.set(frame.head?.pitch ?? 0, frame.head?.yaw ?? 0, frame.head?.roll ?? 0, 'ZXY');
  applyLandmarkPose(joints, hands, frame);
  const handImage = hands.map(imagePoints);
  const metrics = {};
  const wrists = {};
  for (const [i, side] of sides.entries()) {
    const points = handImage[i];
    const palmLength = Math.max(.001, points[9].distanceTo(points[0]));
    const outline = visual.outline?.[side];
    if (outline) {
      const [opening, top, dy] = outline;
      (metrics.thumb_opening_shortfall ??= {})[side] = Math.max(0, opening - points[4].distanceTo(points[8]) / palmLength);
      (metrics.fingertip_outline_error ??= {})[side] = Math.abs(dy - (points[top].y - points[top-1].y) / palmLength);
    }
    const faceHeight = visual.face_height?.[side];
    if (faceHeight) {
      const mouth = projectImage(head.localToWorld(new T.Vector3(0,.025,.123)));
      const eyeWidth = projectImage(head.localToWorld(new T.Vector3(.086,.113,.12))).distanceTo(
        projectImage(head.localToWorld(new T.Vector3(-.086,.113,.12))));
      (metrics.lower_face_height_error ??= {})[side] = Math.abs((points[faceHeight[0]].y-mouth.y)/eyeWidth-faceHeight[1]);
    }
    if (visual.audit_wrist?.[side] !== undefined) wrists[side] = projectImage(joints.get(names[i]+'_Wrist').getWorldPosition(new T.Vector3()));
    for (const [field, joint, key] of [['wrists', 'Wrist', 'wrist_path_error'], ['elbows', 'Elbow', 'elbow_path_error']]) {
      const source = visual[field]?.[side];
      if (!source) continue;
      const rendered = projectImage(joints.get(names[i] + '_' + joint).getWorldPosition(new T.Vector3()));
      const dx = (rendered.x - source[0]) / .45;
      const dy = (rendered.y - (source[1] + shoulderHeight - viewHeight)) / .45;
      (metrics[key] ??= {})[side] = Math.max(Math.abs(dx), .7 * Math.abs(dy));
      if (joint === 'Wrist') wrists[side] = rendered;
    }
    const palm = visual.palms?.[side];
    if (palm) (metrics.palm_projection_error ??= {})[side] = Math.max(0, palmRatio(points) - palm[0]);
    const compact = visual.compact?.[side];
    if (compact !== undefined) {
      const ratios = fingers.map(j => points[j+3].distanceTo(points[j]) / Math.max(.001, points[j].distanceTo(points[0])));
      (metrics.compact_hand_projection_error ??= {})[side] = Math.max(0, ratios.sort((a,b) => a-b)[2] - compact);
      const bone = index => hands[i].landmarkBones[index].getWorldPosition(new T.Vector3());
      const leastBend = Math.min(...fingers.map(j => {
        const base = bone(j), first = bone(j+1), second = bone(j+2);
        const proximal = first.clone().sub(base);
        return base.sub(bone(0)).angleTo(proximal) + proximal.angleTo(second.sub(first));
      }));
      (metrics.compact_hand_bend_shortfall_deg ??= {})[side] = Math.max(0, 130 - T.MathUtils.radToDeg(leastBend));
    }
    const eye = visual.eyes?.[side];
    if (eye) {
      const [, tip, x, y] = eye;
      const target = projectImage(head.localToWorld(new T.Vector3(x, .113 + y, .155)));
      (metrics.eye_proximity_error ??= {})[side] = points[tip].distanceTo(target) / .172;
    }
  }
  if (visual.hands) {
    const [a, b] = handImage;
    const palm = (a[0].distanceTo(a[9]) + b[0].distanceTo(b[9])) / 2;
    metrics.hand_gap_projection_error = {both: Math.max(0, closestProjectedPair(a, b).length() / Math.max(.001, palm) - visual.hand_gap)};
  }
  if (visual.occluded_hold) {
    const [a,b] = handImage;
    metrics.possible_occluded_hold_break = {both: closestProjectedPair(a,b).length() /
      Math.max(.001, (a[9].distanceTo(a[0])+b[9].distanceTo(b[0]))/2)};
  }
  if (visual.relative_wrist_height !== undefined) {
    const height = name => projectImage(joints.get(name+'_Wrist').getWorldPosition(new T.Vector3())).y;
    metrics.wrist_height_asymmetry = {both: Math.abs((height('L')-height('R'))/.45-visual.relative_wrist_height)};
  }
  if (visual.face_change) {
    metrics.unrepresented_lip_change = {both:visual.face_change[0]};
    metrics.unrepresented_brow_change = {both:frame.browFurrow ? 0 : visual.face_change[1]};
  }
  if (visual.wrists?.left && visual.wrists?.right) {
    const sourceSpan = Math.abs(visual.wrists.left[0] - visual.wrists.right[0]);
    const renderedSpan = Math.abs(wrists.left.x - wrists.right.x);
    metrics.wrist_span_projection_error = {both: Math.abs(sourceSpan - renderedSpan) / .45};
  }
  return {metrics, wrists};
}

function measureSequence(frames) {
  const projected = frames.map((frame, i) => measure(frame, evidence[i]));
  for (const side of sides) {
    let consecutive = 0;
    for (const [i, {metrics, wrists}] of projected.entries()) {
      if (i >= travelWindow && evidence.slice(i-travelWindow,i+1).every(row=>row.audit_wrist?.[side] !== undefined)) {
        const start = i-travelWindow;
        const dy = evidence[i].audit_wrist[side] - evidence[start].audit_wrist[side];
        const rendered = (wrists[side].y-projected[start].wrists[side].y)/.45;
        if (Math.abs(dy) > .055) (metrics.vertical_motion_shortfall ??= {})[side] =
          Math.max(0, 1-rendered/dy);
      }
      consecutive = evidence[i].wrists?.[side] ? consecutive + 1 : 0;
      if (consecutive <= travelWindow) continue;
      const start = i - travelWindow;
      const first = evidence[start].wrists[side], last = evidence[i].wrists[side];
      const sourceTravel = Math.hypot(last[0] - first[0], last[1] - first[1]);
      const renderedTravel = wrists[side].distanceTo(projected[start].wrists[side]);
      (metrics.wrist_travel_projection_error ??= {})[side] = Math.abs(sourceTravel - renderedTravel) / .45;
    }
  }
  return projected.map(frame => frame.metrics);
}

const original = measureSequence(baseline);
const fitted = measureSequence(clip.frames);
const thresholds = {wrist_path_error: .15, elbow_path_error: .18, palm_projection_error: .20, compact_hand_projection_error: .22,
  compact_hand_bend_shortfall_deg: 16,
  eye_proximity_error: .26, hand_gap_projection_error: .33, wrist_span_projection_error: .15, wrist_travel_projection_error: .15};
Object.assign(thresholds, {possible_occluded_hold_break:.60, lower_face_height_error:.38,
  vertical_motion_shortfall:.35, thumb_opening_shortfall:.30, fingertip_outline_error:.26,
  unrepresented_lip_change:.055, unrepresented_brow_change:.045, wrist_height_asymmetry:.14});
const bilateral = new Set(['hand_gap_projection_error', 'wrist_span_projection_error','possible_occluded_hold_break','unrepresented_lip_change','unrepresented_brow_change','wrist_height_asymmetry']);
const briefAlert = new Set(['hand_gap_projection_error', 'compact_hand_bend_shortfall_deg']);
const reviewed = {};
function spans(indices, minimum = 1) {
  const groups = [];
  for (const i of indices) {
    if (groups.at(-1)?.[1] === i - 1) groups.at(-1)[1] = i;
    else groups.push([i, i]);
  }
  return groups.filter(([start, end]) => end - start + 1 >= minimum);
}

for (const [key, threshold] of Object.entries(thresholds)) {
  reviewed[key] = {};
  const minimum = briefAlert.has(key) ? 1 : 2;
  for (const side of bilateral.has(key) ? ['both'] : sides) {
    const rows = original.flatMap((frame, i) => frame[key]?.[side] === undefined ? [] : [[i, frame[key][side], fitted[i][key][side]]]);
    const avg = column => rows.length ? +(rows.reduce((sum, row) => sum + row[column], 0) / rows.length).toFixed(4) : null;
    const ids = rows.map(row => row[0]);
    const observable = new Set(ids);
    const ranges = spans(ids);
    const unsupported = evidence.flatMap((frame, i) => {
      const candidate = key === 'eye_proximity_error' ? frame.eye_candidates?.[side]
        : key === 'palm_projection_error' ? frame.palm_candidates?.[side]
        : key === 'hand_gap_projection_error' && frame.hand_gap !== undefined;
      return candidate && !observable.has(i) ? [i] : [];
    });
    const before = spans(rows.filter(row => row[1] > threshold).map(row => row[0]), minimum);
    const remaining = spans(rows.filter(row => row[2] > threshold).map(row => row[0]), minimum);
    const includes = (intervals, i) => intervals.some(([first, last]) => first <= i && i <= last);
    reviewed[key][side] = {
      observable_frames: rows.length,
      observable_ranges: ranges,
      observation_state: !rows.length && !unsupported.length ? 'no_observable_frames'
        : ranges.some(([start, end]) => end - start >= travelWindow - 1) ? 'observed' : 'limited_support',
      unsupported_candidate_ranges: spans(unsupported),
      threshold,
      minimum_alert_frames: minimum,
      mean_error_before: avg(1),
      mean_error_after: avg(2),
      before,
      remaining,
      resolved: spans(ids.filter(i => includes(before, i) && !includes(remaining, i))),
      persistent: spans(ids.filter(i => includes(before, i) && includes(remaining, i))),
      introduced: spans(ids.filter(i => !includes(before, i) && includes(remaining, i))),
    };
    if (key === 'wrist_travel_projection_error') reviewed[key][side].comparison_window_frames = travelWindow;
  }
}
process.stdout.write(JSON.stringify(reviewed));
