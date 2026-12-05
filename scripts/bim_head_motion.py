"""Recover a sustained change in head direction from local source landmarks."""
import cv2
import mediapipe as mp
import numpy as np
from scipy.ndimage import gaussian_filter1d

from bim_image_fit import runs


def orientation(mesh, image):
    rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    faces = mesh.process(rgb).multi_face_landmarks
    if not faces:
        return None
    h,w = image.shape[:2]
    points = np.array([[p.x*w,-p.y*h,-p.z*w] for p in faces[0].landmark])
    eyes = np.array([np.mean(points[[33,133,159,145]],axis=0),np.mean(points[[263,362,386,374]],axis=0)])
    mouth = points[[61,291]].mean(axis=0)
    across = eyes[1]-eyes[0]
    up = eyes.mean(axis=0)-mouth
    normal = np.cross(across,up)
    if np.linalg.norm(across)<26 or normal[2]<=0:
        return None
    pitch = -np.arctan2(normal[1],normal[2])
    yaw = np.arctan2(normal[0],normal[2])
    roll = np.arctan2(across[1],across[0])
    return np.array([pitch,yaw,roll])


def head_motion_targets(images, rows):
    with mp.solutions.face_mesh.FaceMesh(max_num_faces=1) as mesh:
        raw = {i:angle for i,image in enumerate(images) if (angle:=orientation(mesh,image)) is not None}
    if len(raw)<.86*len(rows):
        return {}
    idle = [v for i,v in raw.items() if (i<.20*len(rows) or i>.86*len(rows))
            and not any(h is not None for h in rows[i]['hands'])]
    if len(idle)<5:
        return {}
    base = np.median(idle,axis=0)
    samples = np.array([raw[i]-base for i in raw])
    times = list(raw)
    angles = np.column_stack([np.interp(range(len(rows)),times,s) for s in samples.T])
    angles = gaussian_filter1d(angles,1.05,axis=0,mode='nearest')
    move = []
    for i,row in enumerate(rows):
        if row['width']<35 or i not in raw:
            continue
        for h in row['hands']:
            if h is None or h['cost']>.69:
                continue
            shoulder = np.asarray(row['body'])[:2,:2].mean(axis=0)
            height = (shoulder[1]-np.asarray(h['xy'])[[4,8,12,16,20],1].min())/row['width']
            pitch,yaw,_ = angles[i]
            if ((abs(pitch)>.22 and height>(.25 if pitch<0 else -.21)) or
                    (abs(yaw)>.29 and height>.07)):
                move.append(i)
                break
    targets = {}
    for start,end in runs(move):
        if end-start<5 or np.max(np.std(angles[start:end+1],axis=0))>.20:
            continue
        for i in range(max(0,start-4),min(len(rows),end+5)):
            blend = min(1,(i-start+5)/5,(end-i+5)/5)
            values = np.clip(angles[i]*.86,[-.53,-.50,-.22],[.53,.50,.22])*blend
            if i not in targets or np.linalg.norm(values)>np.linalg.norm(targets[i]):
                targets[i]=values
    return targets


def apply_head_motion(clip, targets):
    frames = clip['frames']
    for i, angles in targets.items():
        frame = frames[i]
        if frame.get('approach') or frame.get('cheekContact'):
            continue
        axes = ('pitch','yaw','roll')
        old = np.array([frame.get('head',{}).get(axis,0.) for axis in axes])
        weight = np.clip((np.linalg.norm(angles)-.05)/.16,0.,1.)*.82
        revised = old+(angles-old)*weight
        if np.linalg.norm(revised-old)>.009:
            frame['head'] = dict(zip(axes,revised.round(5).tolist()))
    return clip
