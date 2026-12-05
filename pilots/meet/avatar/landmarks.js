import * as T from './vendor/three.module.js';
import { applyImageFit, blendImageFit, projectImage, shoulderHeight, validateImageFit, viewHeight } from './image-fit.js';

const vector = point => new T.Vector3(...point);
const fingertipIndices = [4, 8, 12, 16, 20];
export function directionFrame(across, along) {
  if (along.lengthSq() < 1e-10) return new T.Quaternion();
  const y = along.clone().normalize();
  let x = across.clone().addScaledVector(y, -across.dot(y));
  if (x.lengthSq() < 1e-10) {
    x = Math.abs(y.z) < .8 ? new T.Vector3(0, 0, 1) : new T.Vector3(1, 0, 0);
    x.addScaledVector(y, -x.dot(y));
  }
  x.normalize();
  return new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(x, y, x.clone().cross(y).normalize()));
}
export function validateLandmarks(clip) {
  const points = (value, count) => Array.isArray(value) && value.length === count && value.every(point => Array.isArray(point) && point.length === 3 && point.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 10));
  if (clip?.format !== 'landmarks-v1' || clip.fps !== 20 || !Array.isArray(clip.frames) || clip.frames.length < 2 || clip.frames.length > 301 || clip.frames.some(frame => !points(frame.pose, 6) || frame.left !== null && !points(frame.left, 21) || frame.right !== null && !points(frame.right, 21))) throw new Error('Invalid prerecorded landmark track.');
  if (clip.armScale !== undefined && (!Array.isArray(clip.armScale) || clip.armScale.length !== 2 ||
      !clip.armScale.every(scale => Number.isFinite(scale) && scale >= .85 && scale <= 1.25))) {
    throw new Error('Arm scales must be between 0.85 and 1.25.');
  }
  for (const frame of clip.frames) {
    const { contact, cheekContact, approach, left, right, head, eyesClosed, browFurrow, leftTrackingWeight, rightTrackingWeight, imageFit } = frame;
    if (imageFit !== undefined && !validateImageFit(imageFit, frame)) throw new Error('Invalid source-image fit.');
    for (const weight of [leftTrackingWeight, rightTrackingWeight]) {
      if (weight !== undefined && (!Number.isFinite(weight) || weight < 0 || weight > 1)) throw new Error('Invalid hand tracking weight.');
    }
    if (head !== undefined && (!Number.isFinite(head?.pitch) || Math.abs(head.pitch) > Math.PI / 3 ||
        !Number.isFinite(head.roll) || Math.abs(head.roll) > Math.PI / 3)) {
      throw new Error('Head pitch and roll must be finite angles in radians up to 60 degrees.');
    }
    if (head?.yaw !== undefined && (!Number.isFinite(head.yaw) || Math.abs(head.yaw) > Math.PI / 3)) {
      throw new Error('Head yaw must be a finite angle in radians up to 60 degrees.');
    }
    if (frame.lipPurse !== undefined && (!Number.isFinite(frame.lipPurse) || frame.lipPurse < 0 || frame.lipPurse > 1)) throw new Error("Invalid lip purse strength.");
    if (frame.mouthFrown !== undefined && (!Number.isFinite(frame.mouthFrown) || frame.mouthFrown < 0 || frame.mouthFrown > 1)) throw new Error("Invalid mouth frown strength.");
    for (const key of ['mouthOpen', 'tongueOut', 'cheekPuff']) {
      const amount = frame[key];
      if (amount !== undefined && (!Number.isFinite(amount) || amount < 0 || amount > 1)) {
        throw new Error(`${key} must be between 0 and 1.`);
      }
    }
    if (eyesClosed !== undefined && (!Number.isFinite(eyesClosed) || eyesClosed < 0 || eyesClosed > 1)) {
      throw new Error('Eye closure must be between 0 and 1.');
    }
    if (browFurrow !== undefined && (!Number.isFinite(browFurrow) || browFurrow < 0 || browFurrow > 1)) {
      throw new Error('Brow furrow must be between 0 and 1.');
    }
    if (cheekContact != null) {
      const { side, point, weight, nearNose } = cheekContact;
      if (!(side === 'left' && left || side === 'right' && right) || !Number.isInteger(point) || point < 1 || point > 20 ||
          !Number.isFinite(weight) || weight <= 0 || weight > 1 || contact != null) {
        throw new Error('Cheek contact requires a tracked hand, landmark 1–20 and one contact weight in (0, 1].');
      }
      if (nearNose !== undefined && (!Number.isFinite(nearNose) || nearNose < 0 || nearNose > 1)) {
        throw new Error('Near-nose blend must be between 0 and 1.');
      }
    }
    if (approach != null) {
      const { side, point, target, weight } = approach;
      if (!(side === 'left' && left || side === 'right' && right) || !fingertipIndices.includes(point) ||
          !['eye_outer', 'other_palm_side'].includes(target) ||
          target === 'other_palm_side' && !(left && right) ||
          !Number.isFinite(weight) || weight <= 0 || weight > 1 || contact != null || cheekContact != null) {
        throw new Error('A reviewed approach needs a tracked fingertip, a visible target and one weight in (0, 1].');
      }
    }
    if (contact == null) continue;
    if (!left || !right || !fingertipIndices.includes(contact.left) || !fingertipIndices.includes(contact.right) ||
        !Number.isFinite(contact.weight) || contact.weight <= 0 || contact.weight > 1) {
      throw new Error('Fingertip contact requires two tracked fingertips and a weight in (0, 1].');
    }
  }
  return clip;
}

function aimArmBone(node, side, direction) {
  const target = new T.Quaternion().setFromUnitVectors(new T.Vector3(side, 0, 0), direction.normalize());
  node.quaternion.copy(node.parent.getWorldQuaternion(new T.Quaternion()).invert().multiply(target));
  node.updateWorldMatrix(true, true);
}

export function applyBodyLandmarks(joints, frame) {
  for (const [name, side, shoulderIndex, elbowIndex, wristIndex] of [['L', 1, 0, 2, 4], ['R', -1, 1, 3, 5]]) {
    for (const [jointName, start, end] of [['Shoulder', shoulderIndex, elbowIndex], ['Elbow', elbowIndex, wristIndex]]) {
      const node = joints.get(`${name}_${jointName}`), delta = vector(frame.pose[end]).sub(vector(frame.pose[start]));
      if (delta.lengthSq() < 1e-8) continue;
      aimArmBone(node, side, delta);
    }
  }
}

export function setWristPosition(joints, name, side, target, elbowGuide, fullElbowSearch = false) {
  const shoulder = joints.get(`${name}_Shoulder`), elbow = joints.get(`${name}_Elbow`), wrist = joints.get(`${name}_Wrist`);
  const origin = shoulder.getWorldPosition(new T.Vector3());
  const oldElbow = elbow.getWorldPosition(new T.Vector3());
  const oldWrist = wrist.getWorldPosition(new T.Vector3());
  const wristRotation = wrist.getWorldQuaternion(new T.Quaternion());
  const upper = oldElbow.distanceTo(origin), lower = oldWrist.distanceTo(oldElbow);
  const direction = target.clone().sub(origin);
  const reach = T.MathUtils.clamp(direction.length(), Math.abs(upper - lower) + 1e-6, upper + lower - 1e-6);
  if (direction.lengthSq() < 1e-10) direction.copy(oldWrist).sub(origin);
  direction.normalize();
  const bend = oldElbow.sub(origin);
  bend.addScaledVector(direction, -bend.dot(direction));
  if (bend.lengthSq() < 1e-10) {
    bend.crossVectors(direction, Math.abs(direction.y) > .9 ? new T.Vector3(1, 0, 0) : new T.Vector3(0, 1, 0));
  }
  const along = (upper * upper + reach * reach - lower * lower) / (2 * reach);
  bend.setLength(Math.sqrt(Math.max(0, upper * upper - along * along)));
  const center = direction.clone().multiplyScalar(along);
  if (elbowGuide && bend.lengthSq() > 1e-9) {
    const [x, y, weight] = elbowGuide;
    const target = new T.Vector2(x, y + shoulderHeight - viewHeight);
    const score = angle => projectImage(origin.clone().add(center).add(bend.clone().applyAxisAngle(direction, angle)))
      .distanceToSquared(target) + (fullElbowSearch ? .0018 : .010) * angle * angle;
    let best = 0, error = score(0);
    const limit = fullElbowSearch ? 32 : 8;
    for (let step = -limit; step <= limit; step++) {
      const angle = step * Math.PI / 36;
      const candidate = score(angle);
      if (candidate < error) [best, error] = [angle, candidate];
    }
    bend.applyAxisAngle(direction, best * weight);
  }
  const elbowOffset = bend.add(center);
  aimArmBone(shoulder, side, elbowOffset.clone());
  aimArmBone(elbow, side, direction.multiplyScalar(reach).sub(elbowOffset));
  wrist.quaternion.copy(elbow.getWorldQuaternion(new T.Quaternion()).invert().multiply(wristRotation));
  wrist.updateWorldMatrix(true, true);
}

export function applyLandmarkPose(joints, hands, frame) {
  applyBodyLandmarks(joints, frame);
  hands[0].applyLandmarks(frame.left, frame.leftTrackingWeight);
  hands[1].applyLandmarks(frame.right, frame.rightTrackingWeight);
  if (frame.imageFit) applyImageFit(joints, hands, frame.imageFit, setWristPosition);
  const { contact, cheekContact, approach } = frame;
  if (!contact && !cheekContact && !approach) return true;
  const side = (cheekContact || approach)?.side === 'left' ? 1 : -1;
  const name = side === 1 ? 'L' : 'R';
  const hand = hands[side === 1 ? 0 : 1];
  const marker = approach ? hand.fingertips[approach.point]
    : cheekContact ? hand.landmarkBones[cheekContact.point] : hands[1].fingertips[contact.right];
  // The cheek anchor is on the skin ellipsoid in the avatar head's own coordinate system.
  const anchor = approach ? approachAnchor(joints, hands, side, approach.target)
    : cheekContact ? joints.get('Head').localToWorld(new T.Vector3(side * .108, .061, .086))
    : hands[0].fingertips[contact.left].getWorldPosition(new T.Vector3());
  const point = marker.getWorldPosition(new T.Vector3());
  const offset = anchor.sub(point);
  if (cheekContact?.nearNose) {
    const indexTip = hands[side === 1 ? 0 : 1].fingertips[8].getWorldPosition(new T.Vector3());
    const besideNose = joints.get('Head').localToWorld(new T.Vector3(side * .042, .080, .170));
    offset.lerp(besideNose.sub(indexTip), cheekContact.nearNose);
  }
  const target = point.clone().addScaledVector(offset, (approach || cheekContact || contact).weight);
  const wrist = joints.get(`${name}_Wrist`).getWorldPosition(new T.Vector3());
  setWristPosition(joints, name, side, wrist.add(target).sub(point));
  return marker.getWorldPosition(point).distanceTo(target) <= .005;
}

function approachAnchor(joints, hands, side, target) {
  if (target === 'eye_outer') {
    // Position the fingertip beside the eye with clearance from the face surface.
    return joints.get('Head').localToWorld(new T.Vector3(side * .097, .094, .144));
  }
  const palm = hands[side === 1 ? 1 : 0].landmarkBones;
  const wrist = palm[0].getWorldPosition(new T.Vector3());
  const middle = palm[9].getWorldPosition(new T.Vector3());
  const anchor = wrist.lerp(middle, .64);
  const edges = [5, 17].map(index => palm[index].getWorldPosition(new T.Vector3()).x);
  // Leave clearance from the opposite palm. The source only establishes projection.
  const edge = side === 1 ? Math.max(...edges) : Math.min(...edges);
  anchor.x += (edge - middle.x) * .64 + side * .024;
  anchor.z += .030;
  return anchor;
}

export function blendLandmarks(a, b, mix) {
  const blend = (first, second) => !first || !second ? (mix < .5 ? first : second) : first.map((point, i) => point.map((value, axis) => value + (second[i][axis] - value) * mix));
  const frame = { pose: blend(a.pose, b.pose), left: blend(a.left, b.left), right: blend(a.right, b.right) };
  for (const side of ['left', 'right']) {
    const key = side + 'TrackingWeight';
    if (a[key] === undefined && b[key] === undefined) continue;
    frame[side] = frame[side] ?? a[side] ?? b[side];
    frame[key] = T.MathUtils.lerp(a[key] ?? Number(Boolean(a[side])), b[key] ?? Number(Boolean(b[side])), mix);
  }
  if (a.head || b.head) frame.head = {
    pitch: T.MathUtils.lerp(a.head?.pitch ?? 0, b.head?.pitch ?? 0, mix),
    roll: T.MathUtils.lerp(a.head?.roll ?? 0, b.head?.roll ?? 0, mix),
  };
  if (a.head?.yaw !== undefined || b.head?.yaw !== undefined) {
    frame.head.yaw = T.MathUtils.lerp(a.head?.yaw ?? 0, b.head?.yaw ?? 0, mix);
  }
  if (a.lipPurse !== undefined || b.lipPurse !== undefined) frame.lipPurse = T.MathUtils.lerp(a.lipPurse ?? 0, b.lipPurse ?? 0, mix);
  if (a.mouthFrown !== undefined || b.mouthFrown !== undefined) frame.mouthFrown = T.MathUtils.lerp(a.mouthFrown ?? 0, b.mouthFrown ?? 0, mix);
  for (const key of ['mouthOpen', 'tongueOut', 'cheekPuff']) {
    if (a[key] !== undefined || b[key] !== undefined) frame[key] = T.MathUtils.lerp(a[key] ?? 0, b[key] ?? 0, mix);
  }
  if (a.eyesClosed !== undefined || b.eyesClosed !== undefined) {
    frame.eyesClosed = T.MathUtils.lerp(a.eyesClosed ?? 0, b.eyesClosed ?? 0, mix);
  }
  if (a.browFurrow !== undefined || b.browFurrow !== undefined) {
    frame.browFurrow = T.MathUtils.lerp(a.browFurrow ?? 0, b.browFurrow ?? 0, mix);
  }
  if (a.imageFit || b.imageFit) frame.imageFit = blendImageFit(a.imageFit, b.imageFit, frame, mix);
  const first = a.approach || a.cheekContact || a.contact, second = b.approach || b.cheekContact || b.contact;
  const mark = mix < .5 ? first || second : second || first;
  if (!mark) return frame;
  const approach = mark === a.approach || mark === b.approach;
  const cheek = mark === a.cheekContact || mark === b.cheekContact;
  const singleHand = cheek || approach && mark.target === 'eye_outer';
  if (singleHand ? !frame[mark.side] : !frame.left || !frame.right) return frame;
  const changed = first && second && (first.left !== second.left || first.right !== second.right ||
    first.side !== second.side || first.point !== second.point || first.target !== second.target);
  const weight = changed ? mark.weight * Math.abs(1 - 2 * mix)
    : (first?.weight || 0) * (1 - mix) + (second?.weight || 0) * mix;
  if (weight > 0) frame[approach ? 'approach' : cheek ? 'cheekContact' : 'contact'] = { ...mark, weight };
  if (frame.cheekContact && !changed && (a.cheekContact?.nearNose !== undefined || b.cheekContact?.nearNose !== undefined)) {
    frame.cheekContact.nearNose = T.MathUtils.lerp((first || second).nearNose ?? 0, (second || first).nearNose ?? 0, mix);
  }
  return frame;
}

export function findUnmarkedFingertipContacts(frames) {
  const distance2D = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const candidates = [];
  for (const left of fingertipIndices) {
    for (const right of fingertipIndices) {
      let start = 0, marked = false;
      for (let index = 0; index <= frames.length; index++) {
        const frame = frames[index];
        if (frame?.left && frame.right) {
          const palmSize = (distance2D(frame.left[0], frame.left[9]) + distance2D(frame.right[0], frame.right[9])) / 2;
          if (palmSize > 1e-6 && distance2D(frame.left[left], frame.right[right]) <= palmSize * .45) {
            marked ||= frame.contact?.left === left && frame.contact.right === right && frame.contact.weight === 1;
            continue;
          }
        }
        // A short run of close points in the image is a review hint; depth is ambiguous.
        if (index - start >= 3 && !marked) candidates.push({ start, end: index - 1, left, right });
        start = index + 1;
        marked = false;
      }
    }
  }
  return candidates.sort((a, b) => a.start - b.start);
}
