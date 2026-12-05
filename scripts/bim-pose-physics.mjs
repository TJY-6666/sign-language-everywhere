import { CapsuleGeometry, Matrix4, Vector3 } from '../extension/avatar/vendor/three.module.js';
import { armRadii, cheekPuffExtent, headShape, neckShape, noseShape, torsoDepth, torsoProfile } from '../extension/avatar/rig-geometry.js';

const world = node => node.getWorldPosition(new Vector3());
export const depthLimit = .012;
const armLengths = [.28,.25];
const segmentAngle = Math.PI/12;
const zAxis = new Vector3(0,0,1);
const armVertices = armRadii.map((radius,i) =>
  new CapsuleGeometry(radius,armLengths[i]-2*radius,4,10).attributes.position);

function insideEllipsoid(point, [x,y,z,a,b,c]) {
  return Math.max(0, (1-Math.hypot((point.x-x)/a,(point.y-y)/b,(point.z-z)/c))*Math.min(a,b,c));
}

function insideTorso(point) {
  const i = torsoProfile.findIndex(([, y]) => y > point.y);
  if (i < 1) return 0;
  const [a, low] = torsoProfile[i-1], [b, high] = torsoProfile[i];
  const radius = a+(b-a)*(point.y-low)/(high-low);
  const z = point.z/torsoDepth;
  const theta = Math.atan2(point.x,z);
  const sector = (Math.floor(theta/segmentAngle)+.5)*segmentAngle;
  const wall = radius*Math.cos(segmentAngle/2)/Math.cos(theta-sector);
  return Math.max(0,(wall-Math.hypot(point.x,z))*torsoDepth);
}

function insideSegment(point, elbow, wrist, radius) {
  const position = point.clone().sub(elbow);
  const amount = Math.max(0, Math.min(1, position.dot(wrist)/Math.max(1e-8,wrist.lengthSq())));
  return Math.max(0, radius-position.addScaledVector(wrist,-amount).length());
}

export function measurePosePhysics({ joints, hands, head }, side, meshStride = 3) {
  const index = side === 'left' ? 0 : 1;
  const name = index ? 'R' : 'L', opposite = index ? 'L' : 'R';
  const arm = label => ['Shoulder','Elbow','Wrist'].map(part => world(joints.get(`${label}_${part}`)));
  const [shoulder, elbow, wrist] = arm(name);
  const [, otherElbow, otherWrist] = arm(opposite);
  const otherForearm = otherWrist.sub(otherElbow);
  const forearm = wrist.clone().sub(elbow);
  const innerAngle = elbow.clone().sub(shoulder).negate().angleTo(forearm);
  const palm = world(hands[index].landmarkBones[9]).sub(wrist);
  const wristAngle = forearm.angleTo(palm);
  const otherBones = hands[1-index].landmarkBones.map(world);
  const fingers = [5,9,13,17];
  const opposing = [[0,5,.023],[0,9,.025],[0,13,.023],[0,17,.020],
    ...[1,...fingers].flatMap(base => [0,1,2].map(j => [base+j,base+j+1,.010-j*.001]))]
    .map(([a,b,radius])=>[otherBones[a],otherBones[b].clone().sub(otherBones[a]),radius]);
  head.updateWorldMatrix(true,false);
  const inverseHead = new Matrix4().copy(head.matrixWorld).invert();
  const inverseNeck = new Matrix4().copy(joints.get('Neck').matrixWorld).invert();
  const point = new Vector3(), local = new Vector3();
  const depth = { head: 0, neck: 0, torso: 0, oppositeForearm: 0, oppositeHand: 0 };
  const puff = cheekPuffExtent * (head.userData.cheekPuff ?? 0);
  const face = puff ? [headShape[0], headShape[1], headShape[2], headShape[3]+puff, headShape[4], headShape[5]+puff] : headShape;
  function sample(point, includeTorso = true) {
    local.copy(point).applyMatrix4(inverseHead);
    depth.head = Math.max(depth.head, insideEllipsoid(local,face), insideEllipsoid(local,noseShape));
    depth.neck = Math.max(depth.neck, insideEllipsoid(local.copy(point).applyMatrix4(inverseNeck),neckShape));
    if (includeTorso) depth.torso = Math.max(depth.torso, insideTorso(point));
    depth.oppositeForearm = Math.max(depth.oppositeForearm, insideSegment(point,otherElbow,otherForearm,armRadii[1]));
    if (point.distanceToSquared(otherBones[9]) < .20**2) {
      for (const [start,vector,radius] of opposing) {
        depth.oppositeHand = Math.max(depth.oppositeHand, insideSegment(point,start,vector,radius));
      }
    }
  }

  // Sample the actual deformed hand instead of judging a fingertip alone.
  const mesh = hands[index].mesh;
  // SkinnedMesh refreshes its inverse bind transform in updateMatrixWorld.
  mesh.updateWorldMatrix(true,false);
  mesh.updateMatrixWorld(true);
  const count = mesh.geometry.attributes.position.count;
  for (let i = 0; i < count; i += meshStride) sample(mesh.getVertexPosition(i,point).applyMatrix4(mesh.matrixWorld));

  // The proximal sleeve overlaps the shoulder by design. Check the rest of the arm.
  const segments = [[shoulder,elbow,armRadii[0],.55],[elbow,wrist,armRadii[1],0]];
  for (const [a,b,radius,start] of segments) {
    const axis = b.clone().sub(a).normalize();
    const tangent = new Vector3(0,0,1).cross(axis);
    if (tangent.lengthSq() < .01) tangent.set(0,1,0).cross(axis);
    tangent.setLength(radius);
    for (let i = 0; i <= 6; i++) {
      const center = a.clone().lerp(b,start+(1-start)*i/6);
      sample(center,false);
      for (let step = 0; step < 8; step++) {
        sample(point.copy(tangent).applyAxisAngle(axis,step*Math.PI/4).add(center),false);
      }
    }
  }
  for (const [i,joint] of ['Shoulder','Elbow'].entries()) {
    const parent = joints.get(`${name}_${joint}`);
    const sideSign = index ? -1 : 1;
    const length = i ? forearm.length() : shoulder.distanceTo(elbow);
    for (let v=0;v<armVertices[i].count;v++) {
      point.fromBufferAttribute(armVertices[i],v);
      point.y *= length/armLengths[i];
      point.applyAxisAngle(zAxis,-Math.PI/2);
      point.x += sideSign*length/2;
      if (i===0 && sideSign*point.x<length*.55) continue;
      depth.torso = Math.max(depth.torso,insideTorso(point.applyMatrix4(parent.matrixWorld)));
    }
  }
  return { depth, elbowDegrees: innerAngle*180/Math.PI, wristDegrees: wristAngle*180/Math.PI,
    wrist, elbow, upper: elbow.distanceTo(shoulder), lower: forearm.length() };
}

export function physicalIssues(metrics, scale = [1,1]) {
  const collision = Object.entries(metrics.depth).filter(([, depth]) => depth > depthLimit).map(([body]) => body);
  if (metrics.elbowDegrees < 22) collision.push('elbow');
  // A broad bend limit leaves room for the combined wrist and forearm orientation.
  if (metrics.wristDegrees > 114) collision.push('wrist');
  if (Math.abs(metrics.upper-.28*scale[0]) > .0005 || Math.abs(metrics.lower-.25*scale[1]) > .0005) collision.push('boneLength');
  return collision;
}

export function correctionStep(previous, current) {
  const offset = (entry, joint) => entry.after[joint].clone().sub(entry.before[joint]);
  return Math.max(...['elbow','wrist'].map(joint=>offset(previous,joint).distanceTo(offset(current,joint))));
}
