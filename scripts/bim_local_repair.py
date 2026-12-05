"""Conservative local proposals from the original MFD measurements."""
from collections import Counter
from copy import deepcopy
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from scipy.spatial.transform import Rotation

from reviewed_hand import blend_fingers, palm_basis


SIDES = ("left", "right")
TIPS = (4, 8, 12, 16, 20)
CONTACT_POINTS = (4, 5, 8, 9, 12, 13, 16, 17, 20)
REGIONS = {
    "right_eye": (33, 130, 145), "left_eye": (263, 359, 374),
    "right_cheek": (50, 101), "left_cheek": (280, 330),
    "right_mouth_corner": (61,), "left_mouth_corner": (291,), "chin": (152, 199),
}
cv2.setNumThreads(1)


def contiguous(values):
    spans = []
    for value in sorted(set(values)):
        if spans and value == spans[-1][-1] + 1:
            spans[-1].append(value)
        else:
            spans.append([value])
    return spans


def bridge_one_frame(clip, source):
    edits = []
    frames = clip["frames"]
    before_edits = deepcopy(frames)
    for index in range(1, len(frames)-1):
        frame = frames[index]
        for side, wrist, elbow in (("left", 4, 2), ("right", 5, 3)):
            previous, missing, following = before_edits[index-1:index+2]
            if missing[side] is not None or previous[side] is None or following[side] is None:
                continue
            a, b = np.asarray(previous[side]), np.asarray(following[side])
            try:
                first, first_length = palm_basis(a)
                second, second_length = palm_basis(b)
            except ValueError:
                continue
            a_local, b_local = (a-a[0])@first/first_length, (b-b[0])@second/second_length
            angular = Rotation.from_matrix(first.T@second)
            width = np.linalg.norm(np.subtract(previous["pose"][0][:2], previous["pose"][1][:2]))
            delta = np.linalg.norm(np.subtract(previous["pose"][wrist][:2], following["pose"][wrist][:2]))
            if (width < .10 or delta > .30*width or angular.magnitude() > .72 or
                np.sqrt(np.mean(np.sum((a_local-b_local)**2,axis=1))) > .23):
                continue

            original = source["frames"]
            # Preserve a real change of course even when a fingertip disappears.
            points = np.asarray([original[j]["pose"][wrist][:2] for j in (index-1,index,index+1)])
            if np.linalg.norm(points[1]-(points[0]+points[2])/2) > .10*width:
                continue
            try:
                local = blend_fingers(a_local,b_local,.5)
            except ValueError:
                continue
            for joint in (elbow, wrist):
                frame["pose"][joint] = np.mean([previous["pose"][joint],following["pose"][joint]],axis=0).round(6).tolist()
            basis = first@Rotation.from_rotvec(angular.as_rotvec()*.5).as_matrix()
            frame[side] = (local@basis.T*((first_length+second_length)/2)+frame["pose"][wrist]).round(6).tolist()
            frame[side+"TrackingWeight"] = min(previous.get(side+"TrackingWeight",1),following.get(side+"TrackingWeight",1))
            # Interpolate only established image targets. Never create a contact across an evidence gap.
            for key in ("wrists","elbows"):
                first_fit = previous.get("imageFit",{}).get(key,{}).get(side)
                second_fit = following.get("imageFit",{}).get(key,{}).get(side)
                if first_fit and second_fit:
                    frame.setdefault("imageFit",{}).setdefault(key,{})[side]=np.mean([first_fit,second_fit],axis=0).tolist()
            edits.append({"rule":"gap","frames":[index,index],"side":side})
    return edits


def source_route(frame, side):
    pose = np.asarray(frame["pose"])[:,:2]
    span = np.linalg.norm(pose[0]-pose[1])
    if span < .15:
        return None
    index = SIDES.index(side)
    return ((pose[[index+4,index+2]]-pose[:2].mean(axis=0))*.45/span).tolist()


def contact_observations(indices, folder):
    """Recover the visible 2D hand points, independently of the avatar hand shape."""
    observations = {}
    if not indices:
        return observations
    with mp.solutions.pose.Pose(static_image_mode=True,model_complexity=1) as pose, \
         mp.solutions.hands.Hands(static_image_mode=True,model_complexity=0,max_num_hands=2,
                                 min_detection_confidence=.35) as hands:
        for i in sorted(indices):
            image=cv2.imread(str(Path(folder)/f"frame{i:03}.jpg"))
            if image is None:
                continue
            rgb=cv2.cvtColor(image,cv2.COLOR_BGR2RGB)
            detected=pose.process(rgb).pose_landmarks
            if detected is None:
                continue
            height,width=rgb.shape[:2]
            pixels=lambda hand,w,h:np.array([[pt.x*w,pt.y*h] for pt in hand.landmark])
            body=pixels(detected,width,height)
            shoulders=body[[11,12]]
            scale=np.linalg.norm(shoulders[0]-shoulders[1])
            if scale<35:
                continue
            center=shoulders.mean(axis=0)
            wrists=body[[15,16]]
            full=hands.process(rgb).multi_hand_landmarks or []
            observed=[pixels(hand,width,height) for hand in full]
            for wrist in wrists:
                radius=.42*scale
                x0,y0=np.maximum(0,wrist-radius).astype(int)
                x1,y1=np.minimum([width,height],wrist+radius).astype(int)
                if min(x1-x0,y1-y0)<24:
                    continue
                if any(np.linalg.norm(hand[0]-wrist)<.12*scale for hand in observed):
                    continue
                found=hands.process(rgb[y0:y1,x0:x1]).multi_hand_landmarks or []
                for hand in found:
                    observed.append(pixels(hand,x1-x0,y1-y0)+[x0,y0])
            if len(observed)<2:
                continue
            distance=np.array([[np.linalg.norm(hand[0]-wrist)/scale for hand in observed] for wrist in wrists])
            a,b=min(((a,b) for a in range(len(observed)) for b in range(len(observed)) if a!=b),
                    key=lambda pair:distance[0,pair[0]]+distance[1,pair[1]])
            if (max(distance[0,a],distance[1,b])>.25 or
                np.linalg.norm(observed[a][0]-observed[b][0])<.065*scale):
                continue
            observations[i]=tuple((observed[j]-center)*[.45/scale,-.45/scale] for j in (a,b))
    return observations


def contact_spans(clip, report, folder):
    pairs = {}
    frames = clip["frames"]
    indices={i for start,end in report.get("possible_contact",[]) for i in range(start,end+1)
             if frames[i]["left"] is not None and frames[i]["right"] is not None}
    for i,(left,right) in contact_observations(indices,folder).items():
        palm=(np.linalg.norm(left[9]-left[0])+np.linalg.norm(right[9]-right[0]))/2
        choices=np.linalg.norm(left[list(CONTACT_POINTS),None,:]-right[None,list(CONTACT_POINTS),:],axis=2)
        a,b=np.unravel_index(np.argmin(choices),choices.shape)
        if palm>.025 and choices[a,b]<.40*palm:
            pairs[i]=((CONTACT_POINTS[a],CONTACT_POINTS[b]),left,right)
    result = []
    for region in contiguous(pairs):
        if len(region)<4:
            continue
        pair, support = Counter(pairs[i][0] for i in region).most_common(1)[0]
        if support < .35*len(region):
            continue
        a,b=pair
        for offset,i in enumerate(region):
            _,left,right=pairs[i]
            l,r=left[a],right[b]
            if np.linalg.norm(l-r) > .075:
                continue
            window=[j for j in region if abs(j-i)<=2]
            left_target,right_target=np.median(
                [[pairs[j][1][a],pairs[j][2][b]] for j in window],axis=0)
            result.append(dict(rule="contact",frame=i,left=a,right=b,source_left=left_target.tolist(),
                               source_right=right_target.tolist(),
                               routes={side:source_route(frames[i],side) for side in SIDES},
                               weight=min(1,(offset+1)/4,(len(region)-offset)/4)))
    return result


def face_spans(clip, report, folder):
    wanted={}
    for item in report.get("possible_face_proximity_2d",[]):
        start,end=item["frames"]
        if end-start < 3 or item["region"] not in REGIONS:
            continue
        for i in range(max(0,start-3),min(len(clip["frames"]),end+4)):
            wanted.setdefault(i,[]).append((item["hand"],item["region"]))
    # Reports built with a strict near-contact radius do not cover a visible hover.
    # Use the arm measurement only to nominate frames; the hand and face must
    # still be detected independently before a proposal is made.
    for i,frame in enumerate(clip["frames"]):
        for side in SIDES:
            wrist=frame.get("imageFit",{}).get("wrists",{}).get(side)
            if wrist and -.08<wrist[1]<.45 and abs(wrist[0])<.42:
                wanted.setdefault(i,[]).append((side,"hover"))
    if not wanted:
        return []
    observations={}
    with mp.solutions.face_mesh.FaceMesh(static_image_mode=True,max_num_faces=1) as face_mesh, \
         mp.solutions.pose.Pose(static_image_mode=True,model_complexity=1) as pose, \
         mp.solutions.hands.Hands(static_image_mode=True,model_complexity=0,max_num_hands=2,
                                 min_detection_confidence=.32) as detector:
        for i, requested in wanted.items():
            source=clip["frames"][i]
            if not any(source[side] is not None for side,_ in requested):
                continue
            image=cv2.imread(str(Path(folder)/f"frame{i:03}.jpg"))
            if image is None:
                continue
            height,width=image.shape[:2]
            rgb=cv2.cvtColor(image,cv2.COLOR_BGR2RGB)
            face=face_mesh.process(rgb).multi_face_landmarks
            body=pose.process(rgb).pose_landmarks
            if not face or body is None:
                continue
            xy=lambda landmark:np.array([landmark.x*width,landmark.y*height])
            shoulders=np.array([xy(body.landmark[j]) for j in (11,12)])
            span=np.linalg.norm(shoulders[0]-shoulders[1])
            if span < 25:
                continue
            eyes=np.array([xy(face[0].landmark[j]) for j in (33,263)])
            eye_width=np.linalg.norm(eyes[0]-eyes[1])
            if eye_width < 12:
                continue
            hands=[np.array([xy(pt) for pt in hand.landmark])
                   for hand in detector.process(rgb).multi_hand_landmarks or []]
            for side in {item[0] for item in requested}:
                wrist=xy(body.landmark[15 if side=="left" else 16])
                hand=min(hands,key=lambda item:np.linalg.norm(item[0]-wrist),default=None)
                if hand is None or np.linalg.norm(hand[0]-wrist)>.24*span:
                    continue
                tips=hand[list(TIPS)]
                allowed={region for requested_side,region in requested if side==requested_side}
                hovering="hover" in allowed
                allowed.discard("hover")
                if not allowed:
                    allowed=set(REGIONS)|{"right_jaw","left_jaw"}
                if "chin" in allowed or any("cheek" in region or "mouth" in region for region in allowed):
                    allowed.update({"right_jaw","left_jaw","chin","right_cheek","left_cheek",
                                    "right_mouth_corner","left_mouth_corner"})
                landmarks={**REGIONS,"right_jaw":(172,136,150), "left_jaw":(397,365,379)}
                references=[(region,index) for region in sorted(allowed) for index in landmarks[region]]
                anchors=np.array([xy(face[0].landmark[index]) for _,index in references])
                distances=np.linalg.norm(tips[:,None,:]-anchors[None,:,:],axis=2)
                tip,anchor=np.unravel_index(np.argmin(distances),distances.shape)
                gap=distances[tip,anchor]/eye_width
                if gap>(.41 if hovering else .24):
                    continue
                region,_=references[anchor]
                # Keep the side-of-face and height as measured, even within a named region.
                projected=(tips[tip]-eyes.mean(axis=0))*[1,-1]*.172/eye_width
                if max(abs(projected))>.23:
                    continue
                route=source_route(source,side)
                if route is None:
                    continue
                # Prefer the directly observed wrist over the regressed body wrist.
                route[0]=((hand[0]-shoulders.mean(axis=0))*[.45/span,-.45/span]).tolist()
                key=(side,region,TIPS[tip])
                observations.setdefault(key,{})[i]=(gap,projected,route)

    accepted={}
    for (side,region,tip), item in observations.items():
        for span in contiguous(item):
            if len(span)<4:
                continue
            for j,i in enumerate(span):
                gap,projected,route=item[i]
                window=[k for k in span if abs(k-i)<=2]
                projected=np.median([item[k][1] for k in window],axis=0)
                candidate=dict(rule="face",frame=i,side=side,region=region,tip=tip,face_xy=projected.tolist(),
                               route=route,weight=min(1,(j+1)/4,(len(span)-j)/4),gap=gap)
                if (side,i) not in accepted or gap<accepted[side,i]["gap"]:
                    accepted[side,i]=candidate
    return list(accepted.values())


def route_spans(clip, report, proposals, gap_edits):
    """Restore the observed lead-in and release around a supported alignment."""
    frames=clip["frames"]
    weights={}
    for item in proposals+gap_edits:
        i=item.get("frame",item.get("frames",[-1])[0])
        for side in SIDES if item["rule"]=="contact" else (item["side"],):
            for j in range(max(0,i-6),min(len(frames),i+7)):
                key=(side,j)
                weights[key]=max(weights.get(key,0),1-abs(i-j)/7)
    result=[]
    for (side,i),weight in weights.items():
        fit=frames[i].get("imageFit",{})
        wrist=fit.get("wrists",{}).get(side)
        elbow=fit.get("elbows",{}).get(side)
        if not wrist or not elbow or frames[i][side] is None:
            continue
        result.append(dict(rule="route",frame=i,side=side,route=[wrist[:2],elbow[:2]],
                           weight=min(weight,wrist[2],elbow[2])))
    return result
