import { readFile } from 'node:fs/promises';
import * as T from '../extension/avatar/vendor/three.module.js';
import { GLTFLoader } from '../extension/avatar/vendor/loaders/GLTFLoader.js';
import { createHand } from '../extension/avatar/hands.js';
import { shoulderHeight } from '../extension/avatar/image-fit.js';

export async function previewRig(clip) {
  const figure = new T.Group(), joints = new Map(), hands = [];
  function joint(name, parent, x, y) {
    const node = new T.Group();
    node.position.set(x, y, 0);
    parent.add(node);
    joints.set(name, node);
    return node;
  }
  const head = joint('Head', joint('Neck', figure, 0, 1.36), 0, .16);
  for (const [name, side, asset] of [['L', 1, 'left'], ['R', -1, 'right']]) {
    const collar = joint(name + '_Collar', figure, side * .065, shoulderHeight);
    const shoulder = joint(name + '_Shoulder', collar, side * .16, 0);
    const elbow = joint(name + '_Elbow', shoulder, side * .28 * (clip.armScale?.[0] ?? 1), 0);
    const wrist = joint(name + '_Wrist', elbow, side * .25 * (clip.armScale?.[1] ?? 1), 0);
    const bytes = await readFile(new URL(`../extension/avatar/assets/${asset}.glb`, import.meta.url));
    const loader = new GLTFLoader();
    const model = (await loader.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '')).scene;
    hands.push(createHand({ model, name, side, wrist, joints, material: new T.MeshStandardMaterial(), layer: 1 }));
  }
  return { head, joints, hands };
}
