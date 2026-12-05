import * as T from './vendor/three.module.js';

export const viewDistance = 2.65;
export const viewHeight = 1.27;
export const shoulderHeight = 1.30;
const sides = ['left', 'right'];
const fields = ['wrists', 'elbows', 'palms', 'eyes'];
const digits = [8, 12, 16, 20];
const bands = (values, limits) => Array.isArray(values) && values.length === limits.length &&
  values.every((value, index) => Number.isFinite(value) && value >= limits[index][0] && value <= limits[index][1]);
const weight = [0, 1];

export function validateImageFit(fit, frame) {
  if (!fit || typeof fit !== 'object' || Array.isArray(fit)) return false;
  if (fit.hands !== undefined && (!frame.left || !frame.right || !bands([fit.hands], [weight]))) return false;
  for (const field of fields) {
    if (fit[field] === undefined) continue;
    if (!fit[field] || typeof fit[field] !== 'object' || Array.isArray(fit[field])) return false;
    for (const [side, value] of Object.entries(fit[field])) {
      if (!sides.includes(side) || !frame[side]) return false;
      if ((field === 'wrists' || field === 'elbows') && !bands(value, [[-.8, .8], [-.61, .61], weight])) return false;
      if (field === 'palms' && !bands(value, [[0, .5], weight])) return false;
      if (field === 'eyes' && (!Array.isArray(value) || value.length !== 5 ||
          !['left_eye', 'right_eye'].includes(value[0]) || !digits.includes(value[1]) ||
          !bands(value.slice(2), [[-.16, .16], [-.11, .09], weight]))) return false;
    }
  }
  return true;
}

export function blendImageFit(a, b, frame, mix) {
  const fit = {};
  for (const field of fields) {
    for (const side of sides) {
      const first = a?.[field]?.[side], second = b?.[field]?.[side];
      const marked = mix < .5 ? first || second : second || first;
      if (!marked || !frame[side]) continue;
      const end = marked.length - 1;
      const differentEye = field === 'eyes' && first && second && (first[0] !== second[0] || first[1] !== second[1]);
      const value = marked.map((item, i) => {
        if (i === end) return differentEye ? item * Math.abs(1 - 2 * mix)
          : T.MathUtils.lerp(first?.[i] ?? 0, second?.[i] ?? 0, mix);
        return !differentEye && first && second && (field !== 'eyes' || i >= 2)
          ? T.MathUtils.lerp(first[i], second[i], mix) : item;
      });
      if (value[end] > 0) (fit[field] ??= {})[side] = value;
    }
  }
  if (frame.left && frame.right && (a?.hands || b?.hands)) fit.hands = T.MathUtils.lerp(a?.hands || 0, b?.hands || 0, mix);
  return fit;
}

export function projectImage(point) {
  const factor = viewDistance / Math.max(.1, viewDistance - point.z);
  return new T.Vector2(point.x * factor, (point.y - viewHeight) * factor);
}

function moveOnScreen(wrist, delta, limit, move) {
  const point = wrist.getWorldPosition(new T.Vector3());
  const offset = new T.Vector3(delta.x, delta.y, 0).clampLength(0, limit);
  move(point.addScaledVector(offset, (viewDistance - point.z) / viewDistance));
}

export function palmRatio(points) {
  return points[5].distanceTo(points[17]) / Math.max(.001, points[0].distanceTo(points[9]));
}

export function closestProjectedPair(left, right) {
  let closest, distance = Infinity;
  for (const a of left) {
    for (const b of right) {
      const gap = a.distanceTo(b);
      if (gap < distance) {
        closest = a.clone().sub(b);
        distance = gap;
      }
    }
  }
  return closest;
}

export const imagePoints = hand => hand.landmarkBones.map(bone => projectImage(bone.getWorldPosition(new T.Vector3())));

function turnPalm(wrist, hand, target, amount) {
  const initial = wrist.getWorldQuaternion(new T.Quaternion());
  const parentInverse = wrist.parent.getWorldQuaternion(new T.Quaternion()).invert();
  const points = [0, 5, 9, 17].map(i => hand.landmarkBones[i].getWorldPosition(new T.Vector3()));
  const pivot = points[0];
  const axis = points[2].clone().sub(pivot).normalize();
  const turn = new T.Quaternion();
  const ratio = angle => {
    turn.setFromAxisAngle(axis, angle);
    const [w, a, m, b] = points.map(point => projectImage(point.clone().sub(pivot).applyQuaternion(turn).add(pivot)));
    return a.distanceTo(b) / Math.max(.001, w.distanceTo(m));
  };
  const before = ratio(0);
  if (before <= target + .08) return;
  const goal = T.MathUtils.lerp(before, target, .85 * amount);
  let best = 0, error = Math.abs(before - goal);
  for (let i = 1; i <= 11; i++) {
    for (const sign of [-1, 1]) {
      const angle = sign * i * Math.PI / 36;
      const score = Math.abs(ratio(angle) - goal);
      if (score < error) [best, error] = [angle, score];
    }
  }
  wrist.quaternion.copy(parentInverse.multiply(turn.setFromAxisAngle(axis, best).multiply(initial)));
  wrist.updateWorldMatrix(true, true);
}

export function applyImageFit(joints, hands, fit, setWristPosition) {
  const names = ['L', 'R'];
  const wrists = names.map(name => joints.get(name + '_Wrist'));
  const place = (i, goal) => setWristPosition(joints, names[i], i === 0 ? 1 : -1, goal, fit.elbows?.[sides[i]]);
  const move = (i, delta, limit) => moveOnScreen(wrists[i], delta, limit,
    goal => place(i, goal));

  for (const [i, side] of sides.entries()) {
    const wrist = wrists[i];
    const wristFit = fit.wrists?.[side];
    if (wristFit) {
      const [x, y, amount] = wristFit;
      const current = projectImage(wrist.getWorldPosition(new T.Vector3()));
      const delta = new T.Vector2(x, y + shoulderHeight - viewHeight).sub(current);
      // Give the image plane priority in x. Retain most of the inferred depth
      // and avoid feeding crop noise into the up/down path.
      delta.x *= .92 * amount;
      delta.y *= .65 * amount;
      move(i, delta, .25);
    }
    const palm = fit.palms?.[side];
    if (palm) turnPalm(wrist, hands[i], ...palm);
  }

  if (fit.hands && !Object.keys(fit.eyes || {}).length) {
    const [left, right] = hands.map(imagePoints);
    const delta = closestProjectedPair(left, right);
    const limit = .28 * (left[0].distanceTo(left[9]) + right[0].distanceTo(right[9])) / 2;
    const excess = Math.max(0, delta.length() - limit);
    if (excess > 0) {
      delta.setLength(Math.min(.11, excess * .44 * fit.hands));
      move(0, delta.clone().negate(), .11);
      move(1, delta, .11);
    }
  }
  for (const [i, side] of sides.entries()) {
    const eye = fit.eyes?.[side];
    if (!eye) continue;
    const [, point, x, y, amount] = eye;
    const goal = joints.get('Head').localToWorld(new T.Vector3(x, .113 + y, .155));
    const fingertip = hands[i].fingertips[point].getWorldPosition(new T.Vector3());
    const wrist = wrists[i].getWorldPosition(new T.Vector3());
    // Use a stand-off in front of the face. The two-dimensional observation
    // cannot establish which surface, if any, touched the fingertip.
    const offset = goal.sub(fingertip).clampLength(0, .50).multiplyScalar(amount);
    place(i, wrist.add(offset));
  }
}
