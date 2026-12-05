"""Run inside Blender to export a MySign SMPL-X FBX as avatar landmarks."""
import json
from pathlib import Path
import sys

import bpy


def convert(source):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=str(source.resolve()))
    arm, = (item for item in bpy.context.scene.objects if item.type == 'ARMATURE')
    scene = bpy.context.scene
    bones = arm.pose.bones
    first, last = arm.animation_data.action.frame_range
    stride = scene.render.fps / scene.render.fps_base / 20
    count = int((last - first) / stride) + 1
    if not 2 <= count <= 301:
        raise ValueError('Unsupported MySign duration')

    sides = ('left', 'right')
    fingers = ('thumb', 'index', 'middle', 'ring', 'pinky')
    body = [bones[f'{side}_{joint}'] for joint in ('shoulder', 'elbow', 'wrist') for side in sides]
    chains = {side: [[bones[f'{side}_{finger}{i}'] for i in (1, 2, 3)] for finger in fingers] for side in sides}
    distal = {}
    for chain in chains.values():
        for _, middle, tip in chain:
            # FBX display tails can point across a finger. Derive the distal local axis from its rest chain.
            direction = (tip.bone.head_local - middle.bone.head_local) * .75
            distal[tip.name] = tip.bone.matrix_local.to_quaternion().inverted() @ direction

    def frame_at(time):
        scene.frame_set(int(time), subframe=time % 1)
        shoulder, other = (arm.matrix_world @ bone.head for bone in body[:2])
        origin = (shoulder + other) * .5
        scale = .37 / (shoulder - other).length

        def point(coordinates):
            x, y, z = (arm.matrix_world @ coordinates - origin) * scale
            return [round(x, 6), round(z, 6), round(-y, 6)]

        result = {'pose': [point(bone.head) for bone in body]}
        for side in sides:
            hand = [point(bones[f'{side}_wrist'].head)]
            for chain in chains[side]:
                tip = chain[-1]
                hand.extend(point(bone.head) for bone in chain)
                hand.append(point(tip.head + tip.matrix.to_quaternion() @ distal[tip.name]))
            result[side] = hand
        return result

    return dict(format='landmarks-v1', fps=20, frames=[frame_at(first + i * stride) for i in range(count)])


if __name__ == '__main__':
    source, output = map(Path, sys.argv[sys.argv.index('--') + 1:])
    clip = convert(source)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(clip, separators=(',', ':'), allow_nan=False) + '\n', encoding='utf-8')
    print(f'{source.stem}: {len(clip["frames"])} frames')
