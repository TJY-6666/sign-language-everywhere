"""Build a local source-measurement repair using observed wrists, elbows and hand bones."""
import argparse
import json
from pathlib import Path
import importlib

import cv2
import numpy as np
from scipy.ndimage import median_filter, gaussian_filter1d
from scipy.spatial.transform import Rotation

from bim_local_repair import bridge_one_frame
from reviewed_hand import blend_fingers, palm_basis

tracker = importlib.import_module("bim-video-to-landmarks")


def observations(folder, cache):
    if cache.exists():
        return json.loads(cache.read_text(encoding="utf8"))
    frames = tracker.video_frames(folder)
    tracked = tracker.detect(frames, recovered=[[], []])
    faces = list(tracker.facial_observations(frames))
    hands = [tracker.choose([candidates[side] for _,candidates in tracked]) for side in range(2)]
    rows = []
    for i,(body,_) in enumerate(tracked):
        width = float(np.linalg.norm(body[0,:2]-body[1,:2]))
        row = {"body":body.tolist(),"width":width,"hands":[],"eyes":None}
        for side in range(2):
            item=hands[side][i]
            if item is None:
                row["hands"].append(None)
                continue
            rotation,shape,cost,xy=item
            row["hands"].append(dict(spatial=rotation.apply(shape).tolist(),xy=xy.tolist(),cost=float(cost)))
        if faces[i] is not None:
            face=faces[i]
            row["eyes"]=face[[33,263,1]].tolist()
            row["face"]=face[[33,263,61,291,152,199,50,101,280,330,136,150,365,379]].tolist()
        rows.append(row)
    cache.write_text(json.dumps(rows,separators=(",",":")),encoding="utf8")
    return rows


def groups(active):
    starts = []
    for i in sorted(active):
        if starts and starts[-1][-1]==i-1:
            starts[-1].append(i)
        else:
            starts.append([i])
    return (run for run in starts if len(run)>=3)


def clear_screen_fit(frame, side):
    fit=frame.get("imageFit",{})
    for key in ("wrists","elbows","eyes","palms"):
        fit.get(key,{}).pop(side,None)
    fit.pop("hands",None)


def prepare(clip, automatic, rows):
    gaps=bridge_one_frame(clip,automatic)
    width=np.median([row["width"] for row in rows])
    frames=clip["frames"]
    body=np.array([row["body"] for row in rows])
    centers=np.mean(body[:,:2,:2],axis=1)
    pose=(body[:,:,:2]-centers[:,None,:])*[.45/width,-.45/width]
    pose=gaussian_filter1d(median_filter(pose,size=(3,1,1)),.65,axis=0)
    proposals={}
    for j,side in enumerate(("left","right")):
        accepted=[i for i,row in enumerate(rows) if row["hands"][j] is not None
                  and row["hands"][j]["cost"]<.78 and row["width"]>.65*width]
        for span in groups(accepted):
            locals_, rotations, screens, distances = [], [], [], []
            for i in span:
                hand=rows[i]["hands"][j]
                spatial=np.array(hand["spatial"])
                basis,length=palm_basis(spatial)
                locals_.append(spatial@basis/length)
                rotations.append(basis)
                xy=np.array(hand["xy"])
                screens.append((xy-centers[i])*[.45/width,-.45/width])
                face=rows[i].get("face")
                distances.append(float(np.min(np.linalg.norm(xy[[4,8,12,16,20],None,:]-np.array(face)[None,:,:],axis=2))/width) if face else 1.)
            # Keep finger changes distinct from palm turns. Median filtering rejects
            # one-frame landmark spikes while leaving measured thumb openings.
            local=median_filter(np.array(locals_),size=(3,1,1),mode="nearest")
            screens=gaussian_filter1d(median_filter(np.array(screens),size=(3,1,1)),.65,axis=0)
            rotation=Rotation.from_matrix(rotations).as_quat()
            for k in range(1,len(rotation)):
                if np.dot(rotation[k],rotation[k-1])<0:
                    rotation[k]*=-1
            bases=Rotation.from_quat(gaussian_filter1d(rotation,.8,axis=0)).as_matrix()
            for k,i in enumerate(span):
                weight=min(1.,(k+1)/4,(len(span)-k)/4)
                frame, previous = frames[i],frames[i][side]
                target=screens[k]
                # Palm length stays calibrated to the clip; raw detector pixel size is perspective dependent.
                wrist=np.array(frame["pose"][j+4])
                new=(local[k]@bases[k].T)*.085
                if previous is not None:
                    old=np.array(previous)
                    old_local=old-old[0]
                    _,old_length=palm_basis(old)
                    new*=old_length/.085
                    new=new*weight+old_local*(1-weight)
                frame[side]=(wrist+new).round(6).tolist()
                frame[side+"TrackingWeight"]=1.
                face=rows[i].get("face")
                face_points=None
                face_anchor=None
                if face and distances[k]<.34:
                    face=np.asarray(face)
                    eyes=face[:2].mean(axis=0)
                    face_scale=np.array([np.linalg.norm(face[1]-face[0]),face[4,1]-eyes[1]])
                    if min(face_scale)>18:
                        xy=np.array(rows[i]["hands"][j]["xy"])
                        face_points=(xy-eyes)/face_scale
                        tips=[4,8,12,16,20]
                        gap=np.min(np.linalg.norm((xy[tips,None,:]-face[None,:,:])/face_scale,axis=2),axis=1)
                        face_anchor=int(tips[np.argmin(gap)])
                face_near=face_points is not None and bool(min(face_points[[4,8,12,16,20],1])<1.12)
                entry=dict(side=side,weight=weight,wrist=target[0].tolist(),elbow=pose[i,j+2].tolist(),
                           observed=target.tolist(),face_near=face_near)
                if face_near:
                    entry["face_points"]=face_points.tolist()
                    entry["face_anchor"]=face_anchor
                    entry["mouth_height"]=float(np.clip((face[2:4,1].mean()-eyes[1])/face_scale[1],.25,.80))
                proposals.setdefault(i,[]).append(entry)
                clear_screen_fit(frame,side)
        supported={i:entry for i,items in proposals.items() for entry in items if entry["side"]==side}
        for i in range(1,len(frames)-1):
            if i in supported or i-1 not in supported or i+1 not in supported:
                continue
            a,b=supported[i-1],supported[i+1]
            aw,bw=np.array(a["observed"]),np.array(b["observed"])
            palm=min(np.linalg.norm(aw[9]-aw[0]),np.linalg.norm(bw[9]-bw[0]))
            if np.max(np.linalg.norm(aw-bw,axis=1))>.75*palm:
                continue
            left,right=np.array(frames[i-1][side]),np.array(frames[i+1][side])
            local=blend_fingers(left-left[0],right-right[0],.5)
            frame=frames[i]
            frame[side]=(local+np.array(frame["pose"][j+4])).round(6).tolist()
            frame[side+"TrackingWeight"]=1.
            proposals.setdefault(i,[]).append(dict(side=side,weight=.75,face_near=False,
                wrist=((aw[0]+bw[0])/2).tolist(),observed=((aw+bw)/2).tolist(),elbow=pose[i,j+2].tolist()))
            clear_screen_fit(frame,side)
    return gaps,proposals


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    for name in ("folder","before","automatic","cache","output","proposal"):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    read=lambda file:json.loads(file.read_text(encoding="utf8"))
    clip=read(args.before)
    gaps,proposals=prepare(clip,read(args.automatic),observations(args.folder,args.cache))
    args.output.write_text(json.dumps(clip,allow_nan=False,separators=(",",":")),encoding="utf8")
    args.proposal.write_text(json.dumps(dict(gaps=gaps,frames=proposals),allow_nan=False),encoding="utf8")
