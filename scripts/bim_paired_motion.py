"""Source-supported two-hand poses and chest-level approach paths."""
import hashlib
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import cv2
import numpy as np
from scipy.ndimage import gaussian_filter1d

from bim_hand_interactions import interaction_targets
from bim_image_fit import FOLDED_ANGLES, FOLDED_FAN, runs
from bim_source_contacts import platform_targets, point_contact_targets, shared_hand_targets


BODY = [11, 12, 13, 14, 15, 16]
BASES = np.array([5, 9, 13, 17])
TIPS = BASES + 3


def scan_frame(rgb, pose, hands):
    height, width = rgb.shape[:2]
    body = pose.process(rgb)
    if body.pose_landmarks is None:
        return {'width': 0, 'hands': [None, None]}
    coords = np.asarray([[p.x*width, p.y*height, p.z*width] for p in body.pose_landmarks.landmark])[BODY]
    shoulder = float(np.linalg.norm(coords[0, :2]-coords[1, :2]))
    row = {'width': shoulder, 'body': coords.round(4).tolist(), 'hands': [None, None],
           'visibility': [body.pose_landmarks.landmark[i].visibility for i in BODY]}
    if body.pose_world_landmarks:
        row['world_z'] = [body.pose_world_landmarks.landmark[i].z for i in BODY]
    if shoulder < 28:
        return row
    detected = hands.process(rgb)
    if not detected.multi_hand_landmarks:
        return row
    candidate_hands = []
    for landmarks, held in zip(detected.multi_hand_landmarks, detected.multi_handedness):
        label = held.classification[0]
        # The source is not mirrored, while the handedness model assumes a selfie view.
        side = 1 if label.label == 'Left' else 0
        points = np.asarray([[p.x*width,p.y*height,p.z*width] for p in landmarks.landmark])
        candidate_hands.append((side, label.score, points))
    possible = sorted((float(np.linalg.norm(points[0,:2]-coords[4+j,:2])/shoulder)
                       + (0.0 if side==j else .22*score), j, i)
                      for i,(side,score,points) in enumerate(candidate_hands) for j in range(2))
    used = set()
    for distance, j, i in possible:
        if distance > .34 or i in used or row['hands'][j] is not None:
            continue
        side, score, points = candidate_hands[i]
        centered = (points-points[0])*[1,-1,-1]
        row['hands'][j] = {'xy': points[:,:2].round(4).tolist(), 'spatial': centered.round(4).tolist(),
                           'cost': float(distance*2.7+1-score), 'label_agrees': side==j and score>.75}
        used.add(i)
    return row


def conversion_rows(observations, chosen):
    for i, (body, _) in enumerate(observations):
        hands = []
        for side in chosen:
            item = side[i]
            if item is None:
                hands.append(None)
            else:
                turn, shape, cost, xy = item
                hands.append(dict(spatial=turn.apply(shape).tolist(), cost=float(cost), xy=np.asarray(xy).tolist()))
        yield dict(body=np.asarray(body).tolist(), width=float(np.linalg.norm(body[0,:2]-body[1,:2])), hands=hands)


def hand_evidence(hand):
    if hand is None:
        return None
    xy, spatial = np.asarray(hand['xy']), np.asarray(hand['spatial'])
    palm = np.linalg.norm(spatial[9] - spatial[0])
    scale = np.linalg.norm(xy[9] - xy[0])
    if palm < 7:
        return None
    prox = spatial[BASES+1] - spatial[BASES]
    back = spatial[TIPS] - spatial[BASES+1]
    norm = np.linalg.norm(prox,axis=1)*np.linalg.norm(back,axis=1)
    curl = np.sum(prox*back,axis=1)/np.maximum(.001,norm)
    reach = np.linalg.norm(spatial[TIPS]-spatial[BASES],axis=1)/palm
    close = np.linalg.norm(xy[4]-xy[8])/max(1,scale)
    extended = np.sort(curl[1:])[-2] > .74 and np.median(reach[1:]) > .68
    if (hand.get('label_agrees',True) and hand['cost'] <= .48 and scale >= 12
            and close <= .33 and extended and curl[0] < .84):
        return 'ring', xy[[4,8]].mean(axis=0)
    facing = hand.get('label_agrees',True) and hand['cost'] <= .58
    compact = np.median(reach) < .69 and np.max(reach) < .87 and np.max(curl) < .18
    if ((facing or hand['cost'] <= .86 and compact)
            and np.count_nonzero(curl < -.13) >= 3 and np.median(reach) <= .84
            and np.max(reach) < 1.04 and not (close < .16 and extended)):
        return 'fist', xy[[5,6,9,10,13,14,17,18]].mean(axis=0)
    if facing and extended and curl[0] > .72 and close > .44:
        return 'open', None
    return None


def contour_centers(image, body, width):
    if image is None:
        return [None, None]
    middle = body[:2,:2].mean(axis=0)
    mask = cv2.inRange(cv2.cvtColor(image,cv2.COLOR_BGR2HSV),(0,23,100),(23,199,255))
    mask[:max(0,round(middle[1]-.08*width))] = 0
    size = max(2,round(.023*width))
    mask = cv2.morphologyEx(mask,cv2.MORPH_OPEN,np.ones((size,size),np.uint8))
    mask = cv2.morphologyEx(mask,cv2.MORPH_CLOSE,np.ones((size+2,size+2),np.uint8))
    _,_,stats,centers = cv2.connectedComponentsWithStats(mask)
    result = []
    for side,sign in enumerate((1,-1)):
        candidates = []
        for component,center in zip(stats[1:],centers[1:]):
            _,_,w,h,area = component
            if (.004 < area/width**2 < .108 and .47 < w/h < 2.1 and area/(w*h) > .48
                    and .028 < sign*(center[0]-middle[0])/width < 1.16
                    and -.15 < (center[1]-middle[1])/width < .88):
                distance = np.linalg.norm(center-body[4+side,:2])/width
                if distance < .43:
                    candidates.append((distance,center))
        result.append(min(candidates,key=lambda c:c[0])[1] if candidates else None)
    return result


def fill_short_gaps(points, blocked, span):
    known = sorted(points)
    for start,end in zip(known,known[1:]):
        if 1 < end-start <= span and not any(i in blocked for i in range(start+1,end)):
            for i in range(start+1,end):
                t = (i-start)/(end-start)
                points[i] = (1-t)*points[start]+t*points[end]


def open_palm_turns(rows):
    """Find a held, inward-facing pair that turns together and spreads at chest height."""
    signals = {}
    for i, row in enumerate(rows):
        width = row['width']
        if width < 32 or any(h is None or h['cost'] > 1 for h in row['hands']):
            continue
        center = np.asarray(row['body'])[:2,:2].mean(axis=0)
        pair = []
        for hand, sign in zip(row['hands'], (1, -1)):
            xy, points = (np.asarray(hand[key]) for key in ('xy', 'spatial'))
            wrist = (xy[0] - center) * [.45, -.45] / width
            along = points[9] - points[0]
            normal = -sign * np.cross(points[5] - points[17], along)
            size, area = np.linalg.norm(along), np.linalg.norm(normal)
            if size < 7 or area < .1 * size**2 or not -.36 < wrist[1] < .035:
                break
            thumb = (xy[4]-xy[2])*[1,-1]
            reach = np.linalg.norm(points[TIPS] - points[BASES], axis=1) / size
            pair.append((wrist, along / size, normal / area, thumb, np.count_nonzero(reach > .62)))
        if len(pair) == 2:
            signals[i] = pair

    def spacing(index):
        left, right = signals[index]
        return float(left[0][0] - right[0][0])

    inward = [i for i, pair in signals.items() if .025 < spacing(i) < .235
              and all(thumb[1] > .045*rows[i]['width'] and thumb[1] > abs(thumb[0])
                      and -sign*normal[0] > .80 and abs(normal[1]) < .35
                      for (_, _, normal, thumb, _), sign in zip(pair, (1, -1)))]
    forward = [i for i, pair in signals.items() if spacing(i) > .31
               and all(sign*along[0] > .66 and normal[2] > .72 and extended >= 3
                       for (_, along, normal, _, extended), sign in zip(pair, (1, -1)))]
    results = []
    for first, last in runs(inward):
        if last - first < 2:
            continue
        spread = next(((a, b) for a, b in runs(forward)
                       if last < a <= last + 12 and b - a >= 2), None)
        if spread is None:
            continue
        a, b = spread
        gather = list(range(max(first, last-7), last+1))
        opened = list(range(a, min(b, a+5)+1))
        near, far = [np.median([np.stack([h[0] for h in signals[i]]) for i in span], axis=0)
                     for span in (gather, opened)]
        if min((far[0]-near[0])[0], (near[1]-far[1])[0]) < .075:
            continue
        crossing = [next((i for i in range(last+1, a+1) if i in signals
                          and signals[i][side][2][2] >= .62), a) for side in range(2)]
        if abs(crossing[0]-crossing[1]) > 2:
            continue
        gather_straight = []
        for side in (0, 1):
            straight = []
            for i in gather:
                hand = rows[i]['hands'][side]
                if not hand.get('label_agrees') or hand['cost'] > .59:
                    continue
                joints = np.asarray(hand['spatial'])[BASES[:, None] + np.arange(4)]
                arc = np.linalg.norm(np.diff(joints, axis=1), axis=2).sum(axis=1)
                straight.append(np.linalg.norm(joints[:, -1] - joints[:, 0], axis=1) / np.maximum(arc, 1e-3))
            gather_straight.append([int(BASES[j]) for j in range(4)
                                    if len(straight) >= 4 and sum(samples[j] >= .90 for samples in straight)
                                    >= max(4, .75 * len(straight))])
        route = []
        for i in range(first, b+1):
            if i not in signals:
                continue
            pair = signals[i]
            wrists = [p[0].tolist() for p in pair]
            # Use one progress curve for the two palms. Side views mostly establish their facing, not depth.
            angle = float(np.mean([np.arctan2(max(0, p[2][2]), max(.001, abs(p[2][0]))) for p in pair]))
            route.append(dict(index=i, wrists=wrists, turn=angle))
        results.append(dict(gather=gather, open=opened, crossings=crossing, gather_straight=gather_straight,
                            gaps=[spacing(i) for i in gather], route=route, span=[first,b],
                            open_gap=float(np.median([spacing(i) for i in opened]))))
    return results


def scan_turn_rows(frames):
    import mediapipe as mp

    with mp.solutions.pose.Pose(static_image_mode=True, model_complexity=1) as pose, \
         mp.solutions.hands.Hands(static_image_mode=True, model_complexity=0, max_num_hands=2,
                                 min_detection_confidence=.35) as hands, \
         mp.solutions.face_mesh.FaceMesh(static_image_mode=True, max_num_faces=1) as mesh:
        rows = []
        for image in frames:
            rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
            row = scan_frame(rgb, pose, hands)
            if row['width'] >= 32:
                y = max(np.asarray(row['body'])[:2,1])
                if any(hand is not None and min(point[1] for point in hand['xy']) < y-.10*row['width']
                       for hand in row['hands']):
                    faces = mesh.process(rgb).multi_face_landmarks
                    if faces:
                        h,w = image.shape[:2]
                        row['face'] = [[faces[0].landmark[i].x*w,faces[0].landmark[i].y*h]
                                       for i in (33,263,61,291,152,199,50,101,280,330,136,150,365,379)]
            rows.append(row)
        return rows


def check_paired_turn(clip, source, source_sha256):
    """Measure locked originals independently, then check the exact candidate on the rig."""
    fingerprint = hashlib.sha256()

    def frames():
        for index in range(len(clip['frames'])):
            data = (source / f'frame{index:03}.jpg').read_bytes()
            fingerprint.update(hashlib.sha256(data).digest())
            image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f'Unreadable paired-turn source frame {source.name}/{index}')
            yield image

    rows = scan_turn_rows(frames())
    if fingerprint.hexdigest() != source_sha256:
        raise ValueError(f'Paired-turn source hash mismatch for {source.name}')
    turns = open_palm_turns(rows)
    findings = []
    if turns:
        result = subprocess.run(['node', Path(__file__).with_name('check-bim-paired-turn.mjs')],
                                input=json.dumps(dict(clip=clip, turns=turns), allow_nan=False),
                                encoding='utf-8', capture_output=True, check=True)
        findings.extend(json.loads(result.stdout))
    result = dict(detected=len(turns), findings=findings)
    interactions = solve_interactions(clip, rows, check=True)
    if interactions['report']:
        result['interactions'] = [r['mode'] for r in interactions['report']]
        findings.extend(item for r in interactions['report'] for item in r['before'])
    return result


def paired_motion_targets(rows, load_frame=None):
    raw = [[None,None] if r['width'] < 32 else [hand_evidence(h) for h in r['hands']] for r in rows]
    targets = []
    for mode in ('ring','fist'):
        direct = [{i for i,pair in enumerate(raw) if pair[j] and pair[j][0]==mode} for j in range(2)]
        if min(map(len,direct)) < 3:
            continue
        points = [{i:raw[i][j][1] for i in direct[j]} for j in range(2)]
        blocked = []
        for j in range(2):
            other = {i for i,pair in enumerate(raw) if pair[j] and pair[j][0] not in (mode,'open')}
            opened = {i for i,pair in enumerate(raw) if pair[j] and pair[j][0]=='open'}
            blocked.append(other | {i for i in opened if i-1 in opened or i+1 in opened})
        if mode=='fist' and load_frame is not None:
            start,end = max(min(s) for s in direct),min(max(s) for s in direct)
            for i in range(start,end+1):
                row = rows[i]
                if row['width']<32:
                    continue
                # A contour supports position only. The same fist shape needs landmarks bracketing the gap.
                supported = [any(i-10<=k<=i for k in seen) and any(i<=k<=i+10 for k in seen)
                             for seen in direct]
                if not all(supported) or all(i in p for p in points) or any(i in b for b in blocked):
                    continue
                centers = contour_centers(load_frame(i),np.asarray(row['body']),row['width'])
                for j in range(2):
                    if centers[j] is not None:
                        points[j][i] = centers[j]
        for j in range(2):
            fill_short_gaps(points[j],blocked[j],4)
        def screen(i,j):
            row = rows[i]
            return (points[j][i]-np.asarray(row['body'])[:2,:2].mean(axis=0))*[.45/row['width'],-.45/row['width']]

        good = []
        for i in sorted(points[0].keys() & points[1].keys()):
            if rows[i]['width'] < 32:
                continue
            l,r = screen(i,0),screen(i,1)
            if (l[0]-r[0] > -.045 and -.09 < l[0] < .58 and -.58 < r[0] < .09
                    and all(-.40 < y < .18 for y in (l[1],r[1]))
                    and abs(l[1]-r[1]) < .14):
                good.append(i)
        for first,last in runs(good):
            if last-first < 7 or min(sum(first<=i<=last for i in s) for s in direct)<3:
                continue
            route = np.array([[screen(i,j) for j in range(2)] for i in range(first,last+1)])
            route = gaussian_filter1d(route,.61,axis=0,mode='nearest')
            gaps = route[:,0,0]-route[:,1,0]
            low = int(np.argmin(gaps[2:-2]))+2
            # Measure an actual two-sided approach and release. A minimum on its own is not a gesture.
            before, after = route[0]-route[low],route[-1]-route[low]
            if (gaps[low] > (.27 if mode=='fist' else .19)
                    or min(gaps[0]-gaps[low],gaps[-1]-gaps[low]) < (.085 if mode=='fist' else .062)
                    or min(before[0,0],-before[1,0],after[0,0],-after[1,0]) < .024):
                continue
            targets.append(dict(mode=mode,focus=first+low,observed=[sorted(s & set(range(first,last+1))) for s in direct],
                targets=[dict(index=i,weight=min(1.,(i-first+1)/3,(last-i+1)/3),xy=xy.tolist(),
                              observed=[i in s for s in direct])
                         for i,xy in zip(range(first,last+1),route)]))
    return targets


def linked_fist_targets(rows):
    """Follow two closed hands during a joined hold or a coordinated swing."""
    obs=[{},{}]
    close=[]
    for i,row in enumerate(rows):
        if row['width']<34:
            continue
        body=np.asarray(row['body'])[:,:2]
        scale=np.array([.45,-.45])/row['width']
        center=body[:2].mean(axis=0)
        wrists=(body[4:6]-center)*scale
        if np.linalg.norm(wrists[0]-wrists[1])>.235 or min(wrists[:,1])<-.44:
            continue
        close.append(i)
        for n,h in enumerate(row['hands']):
            signal=hand_evidence(h)
            if signal and signal[0]=='fist':
                xy=np.asarray(h['xy'])
                mark=(signal[1]-center)*scale
                fist=(xy[[5,6,8,9,10,12,13,14,16,17,18,20]]-center)*scale
                obs[n][i]=np.r_[mark,(body[n+2]-center)*scale,(xy[9]-xy[0])*scale,fist.ravel()]
    plans=[]
    for first,last in runs(close):
        seen=[[i for i in report if first<=i<=last] for report in obs]
        if last-first<7 or min(map(len,seen))<4:
            continue
        a=max(first,min(seen[0][0],seen[1][0]))
        b=min(last,max(seen[0][-1],seen[1][-1]))
        if any(max([y-x for x,y in zip(s,s[1:])],default=0)>10 or s[0]-a>4 or b-s[-1]>4 for s in seen):
            continue
        tracks=[]
        for n,keys in enumerate(seen):
            observed=np.asarray([obs[n][i] for i in keys])
            samples=np.column_stack([np.interp(range(a,b+1),keys,v) for v in observed.T])
            tracks.append(gaussian_filter1d(samples,.67,axis=0,mode='nearest'))
        pose=np.stack(tracks,axis=1)
        gap=np.linalg.norm(pose[:,0,:2]-pose[:,1,:2],axis=1)
        direct=sorted(set(seen[0])&set(seen[1]))
        if min(gap)>.123 or sum(gap<.156)<5 or not any(gap[i-a]<.154 for i in direct):
            continue
        left=pose[:,0,6:].reshape(-1,12,2)
        right=pose[:,1,6:].reshape(-1,12,2)
        separation=np.linalg.norm(left[:,:,None]-right[:,None,:],axis=-1).min(axis=(1,2))
        plans.append(dict(mode='linked-fists',span=[a,b],observed=direct,gaps=separation.tolist(),
                          positions=pose[:,:,:2].tolist(),elbows=pose[:,:,2:4].tolist(),axes=pose[:,:,4:6].tolist()))
    return plans


def synchronized_wrist_targets(rows):
    tracked={}
    for i,row in enumerate(rows):
        if row['width']<35 or min(row.get('visibility',[0]*6)[4:6])<.73:
            continue
        body=np.asarray(row['body'])[:,:2]
        body=(body-body[:2].mean(axis=0))*[.45/row['width'],-.45/row['width']]
        a,b=body[4:6]
        if .245<a[0]-b[0]<.91 and abs(a[1]-b[1])<.115 and -.51<min(a[1],b[1]):
            tracked[i]=body
    plans=[]
    for a,b in runs(sorted(tracked)):
        if b-a<9:
            continue
        body=gaussian_filter1d(np.asarray([tracked[i] for i in range(a,b+1)]),.85,axis=0,mode='nearest')
        heights=body[:,4:6,1]
        width=body[:,4,0]-body[:,5,0]
        if np.ptp(width)>.39 or min(np.ptp(heights,axis=0))<.18 or np.corrcoef(heights.T)[0,1]<.86:
            continue
        if not all(sum(row['hands'][n] is not None and row['hands'][n]['cost']<.66
                       for row in rows[a:b+1])>=5 for n in (0,1)):
            continue
        plans.append(dict(mode='synchronized-wrists',span=[a,b],heights=heights.tolist(),
                          positions=body[:,4:6].tolist(),elbows=body[:,2:4].tolist()))
    return plans


def transverse_forearm_targets(rows):
    """Keep a long, level forearm across the signing space as the other hand moves."""
    plans=[]
    for n in range(2):
        sign=1 if n==0 else -1
        supported={}
        hand_count=[]
        for i,row in enumerate(rows):
            if row['width']<35 or min(row.get('visibility',[0]*6)[2:6])<.72:
                continue
            body=np.asarray(row['body'])[:,:2]
            scale=np.array([.45,-.45])/row['width']
            center=body[:2].mean(axis=0)
            body=(body-center)*scale
            a,b=body[4:6]
            arm=body[4:6]-body[2:4]
            lead=body[n+4]
            if -sign*arm[n,0]<.29 or abs(arm[n,1])>.107 or abs(lead[0])>.24 or lead[1]<-.47:
                continue
            if sign*arm[1-n,0]<.10 or not .045<abs(a[1]-b[1])<.48:
                continue
            known=0
            for j,hand in enumerate(row['hands']):
                if hand and hand['cost']<.62:
                    wrist=(np.asarray(hand['xy'][0])-center)*scale
                    if np.linalg.norm(wrist-body[j+4])<.105:
                        body[j+4]=body[j+4]*.32+wrist*.68
                        known+=1
            depth=row.get('world_z')
            if depth is None:
                continue
            supported[i]=(body,depth[5]-depth[4])
            if known==2:
                hand_count.append(i)
        for a,b in runs(sorted(supported)):
            if b-a<8 or sum(a<=i<=b for i in hand_count)<4:
                continue
            frames=np.array([supported[i][0] for i in range(a,b+1)])
            if np.ptp(frames[:,n+4,1])>.12 or np.median(abs(frames[:,n+4,1]-frames[:,5-n,1]))<.062:
                continue
            path=gaussian_filter1d(frames,.74,axis=0,mode='nearest')
            difference=np.median([supported[i][1] for i in range(a,b+1)])
            plans.append(dict(mode='transverse-forearm',span=[a,b],active=n,
                              positions=path[:,4:6].tolist(),elbows=path[:,2:4].tolist(),
                              ordering=0 if abs(difference)<.052 else float(np.sign(difference))))
    return plans


def carried_wrist_targets(rows):
    """Track coupled wrist motion while one hand repeatedly hides the other."""
    steady={}
    for i,row in enumerate(rows):
        if row['width']<35 or min(row.get('visibility',[0]*6)[4:6])<.76:
            continue
        arms=np.asarray(row['body'])[:,:2]
        arms=(arms-arms[:2].mean(axis=0))*[.45,-.45]/row['width']
        wrists=arms[4:6]
        if np.linalg.norm(wrists[1]-wrists[0])>.255 or min(wrists[:,1])<-.46:
            continue
        steady[i]=arms
    targets=[]
    for a,b in runs(sorted(steady)):
        if b-a<14:
            continue
        pose=gaussian_filter1d([steady[i] for i in range(a,b+1)],.72,axis=0,mode='nearest')
        wrists=pose[:,4:6]
        if np.ptp(wrists[:,:,0].mean(axis=1))<.40 or np.corrcoef(wrists[:,:,0].T)[0,1]<.92:
            continue
        fist=[[i for i in range(a,b+1) if (cue:=hand_evidence(rows[i]['hands'][n])) and cue[0]=='fist']
              for n in (0,1)]
        if min(map(len,fist))<5 or len(set(fist[0])|set(fist[1]))<(b-a+1)*.63:
            continue
        targets.append(dict(mode='carried-wrists',span=[a,b],positions=wrists.tolist(),
                            elbows=pose[:,2:4].tolist(),fists=fist))
    return targets


def opposing_cup_targets(rows):
    """Locate two open curved hands facing one another with both thumbs low."""
    found={}
    for i,row in enumerate(rows):
        if row['width']<35 or any(not h or not h.get('label_agrees') or h['cost']>.49 for h in row['hands']):
            continue
        body=np.asarray(row['body'])[:,:2]
        scale=np.array([.45,-.45])/row['width']
        center=body[:2].mean(axis=0)
        points=(np.asarray([h['xy'] for h in row['hands']])-center)*scale
        wrists=points[:,0]
        gap=wrists[0]-wrists[1]
        thumbs=points[:,4]
        fingers=points[:,[8,12,16]].mean(axis=1)
        palms=points[:,BASES].mean(axis=1)
        if not .29<gap[0]<.72 or abs(gap[1])>.11 or min(wrists[:,1])<-.48:
            continue
        if np.any((thumbs[:,0]-palms[:,0])*[1,-1]>-.052) or np.any(fingers[:,1]-thumbs[:,1]<.101):
            continue
        spatial=np.asarray([h['spatial'] for h in row['hands']])
        across=spatial[:,5]-spatial[:,17]
        along=spatial[:,9]-spatial[:,0]
        if min(np.linalg.norm(across,axis=1))<10 or min(np.linalg.norm(along,axis=1))<10:
            continue
        spans=np.stack((thumbs-palms,fingers-palms),axis=1)
        digits=np.diff(spatial[:,np.array([1,5,9,13,17])[:,None]+np.arange(4),:],axis=-2)
        digits/=np.maximum(np.linalg.norm(digits,axis=-1,keepdims=True),1e-6)
        found[i]=(wrists,spans,across,along,(body[2:4]-center)*scale,digits)
    targets=[]
    for a,b in runs(sorted(found)):
        if b-a<7:
            continue
        columns=zip(*(found[i] for i in range(a,b+1)))
        positions,relations,across,along,elbows,digits=[gaussian_filter1d(np.array(col),.70,axis=0).tolist() for col in columns]
        targets.append(dict(mode='opposing-cups',span=[a,b],positions=positions,relations=relations,
                            across=across,along=along,elbows=elbows,digits=digits))
    return targets


def apply_paired_motion(clip, rows, load_frame=None, *, turn_rows=None):
    source = rows if turn_rows is None else turn_rows
    from bim_motion_followup import repair_observed_details, repair_source_physics

    clip, physics = repair_source_physics(clip,source)
    evidence = paired_motion_targets(rows,load_frame)
    report = []
    if evidence:
        request = dict(clip=clip,plans=evidence,fold_angles=FOLDED_ANGLES.tolist(),fold_fan=list(FOLDED_FAN))
        checked = subprocess.run(['node',Path(__file__).with_name('bim-fit-paired-hands.mjs')],
                                 input=json.dumps(request,allow_nan=False),encoding='utf-8',
                                 capture_output=True,check=True)
        result = json.loads(checked.stdout)
        clip, report = result['clip'], result['report']
    clip, turns = repair_paired_turn(clip, rows if turn_rows is None else turn_rows)
    interactions = solve_interactions(clip, source)
    result = report + turns + interactions['report']
    if physics:
        result.insert(0,dict(mode='source-physics',stages=physics,accepted=True))
    if load_frame is not None:
        protected=set()
        for phase in result:
            bounds=phase.get('frames') or phase.get('span')
            if bounds is not None and len(bounds):
                protected.update(range(max(0,min(bounds)-5),min(len(source),max(bounds)+6)))
        repaired, details = repair_observed_details(interactions['clip'],source,load_frame,
                                                    protected=protected,settle_idle=True)
        if details:
            return repaired, result+details
    return interactions['clip'], result


def repair_paired_turn(clip, rows):
    turns = open_palm_turns(rows)
    if not turns:
        return clip, []
    run = subprocess.run(['node',Path(__file__).with_name('bim-fit-paired-turn.mjs')],
                         input=json.dumps(dict(clip=clip,turns=turns),allow_nan=False),
                         encoding='utf-8',capture_output=True,check=True)
    result = json.loads(run.stdout)
    return result['clip'], result['report']


def short_continuity_faults(faults):
    return (faults and all(issue['issue'] == 'continuity' for issue in faults)
            and (sum(issue['samples'] for issue in faults) <= 48
                 or all(issue['samples'] <= 48 and all(end-start < 16 for start, end, *_ in issue['ranges'])
                        for issue in faults)))


def solve_interactions(clip, rows, *, check=False, preview=False):
    plans = []
    # Several phases can occur in one recording. Prefer the more specific rule only
    # when it claims the same part of the clip.
    for detector in (interaction_targets, carried_wrist_targets, platform_targets, point_contact_targets, linked_fist_targets,
                     shared_hand_targets, transverse_forearm_targets, opposing_cup_targets, synchronized_wrist_targets):
        for plan in detector(rows):
            first,last = plan['span']
            if not any(first<=other['span'][1] and last>=other['span'][0] for other in plans):
                plans.append(plan)
    plans.sort(key=lambda plan:plan['span'][0])
    if not plans:
        return dict(clip=clip, report=[], preview=None)
    scripts = Path(__file__).parent

    def run_solver(candidate, inspect):
        run = subprocess.run(['node',scripts/'bim-fit-hand-interactions.mjs'],
                             input=json.dumps(dict(clip=candidate,plans=plans,check=inspect,preview=not inspect),allow_nan=False),
                             encoding='utf-8',capture_output=True)
        if run.returncode:
            raise RuntimeError(run.stderr.strip() or 'Hand interaction solver exited unsuccessfully')
        return json.loads(run.stdout)

    evidence = run_solver(clip, True)
    if check or not any(report['before'] for report in evidence['report']):
        return evidence

    def clean(base, source, tag):
        stages = []
        settled = None
        for stage in ('tracking','clearance','transition-jumps'):
            candidate, audit = (base.parent/(tag+stage+suffix) for suffix in ('.json','-audit.json'))
            subprocess.run(['node',scripts/f'bim-fit-{stage}.mjs',base,source,candidate,audit],
                           encoding='utf-8',capture_output=True,check=True)
            physics = json.loads(audit.read_text(encoding='utf-8'))
            old, new = [sum(r['samples'] for r in physics[phase]['checks']) for phase in ('before','after')]
            settled = physics['before']
            if new < old:
                base = candidate
                stages.append(stage)
                settled = physics['after']
            if min(old,new)==0:
                break
        return json.loads(base.read_text(encoding='utf-8')), stages, settled

    def settle_preview(base, source, physics):
        stages = []
        faults = physics['checks']
        collisions = [issue for issue in faults if issue['issue'] != 'continuity']
        if (collisions and all(issue['issue'] in {'torso','oppositeHand','oppositeForearm'} for issue in collisions)
                and sum(issue['samples'] for issue in collisions) <= 8):
            candidate, proof = (base.parent/name for name in ('local-clearance.json','local-clearance-proof.json'))
            subprocess.run(['node',scripts/'bim-fit-clearance.mjs',base,source,candidate,proof,'collision-only'],
                           encoding='utf-8',capture_output=True,check=True)
            clearance = json.loads(proof.read_text(encoding='utf-8'))
            if max(clearance['maxMarkerDrift']) <= .065:
                base, physics = candidate, clearance['after']
                stages.append('local-clearance')
        for index in range(2):
            if not short_continuity_faults(physics['checks']):
                break
            candidate = base.parent/f'local-continuity-{index}.json'
            proof = base.parent/'local-continuity-proof.json'
            subprocess.run(['node',scripts/'bim-bake-soft-transitions.mjs',base,candidate,proof],
                           encoding='utf-8',capture_output=True,check=True)
            settled = json.loads(proof.read_text(encoding='utf-8'))
            if not settled['changed']:
                break
            base, physics = candidate, settled['after']
            stages.append('local-continuity')
        return json.loads(base.read_text(encoding='utf-8')), stages, physics

    with TemporaryDirectory(prefix='bim-interactions-') as tmp:
        base, source = (Path(tmp)/name for name in ('before.json','source.json'))
        base.write_text(json.dumps(clip,allow_nan=False),encoding='utf-8')
        source.write_text(json.dumps(dict(rows=rows),allow_nan=False),encoding='utf-8')
        prepared, stages, _ = clean(base, source, 'pre-')
        result = run_solver(prepared, False)
        for entry, scanned in zip(result['report'],evidence['report']):
            entry['before'] = scanned['before']
            entry['preconditioning'] = stages
        index=result.get('previewIndex')
        if index is not None and result['preview'] and not result['report'][index].get('after'):
            attempt=Path(tmp)/'interaction.json'
            attempt.write_text(json.dumps(result['preview'],allow_nan=False),encoding='utf-8')
            kept={j for j,entry in enumerate(result['report']) if entry['accepted'] or not entry['before']}
            entry = result['report'][index]
            candidates = (lambda: settle_preview(attempt, source, entry['physics']),
                          lambda: clean(attempt, source, 'post-'))
            for propose in candidates:
                finished, cleanup, physics = propose()
                if not physics['passed']:
                    continue
                rechecked = run_solver(finished, True)['report']
                if any(rechecked[j]['before'] for j in kept|{index}):
                    continue
                result['clip'] = finished
                entry.update(accepted=True, physics=physics, postconditioning=cleanup)
                entry.pop('reason',None)
                break
        reach_modes={'transverse-forearm','carried-wrists'}
        blocked=[plan for plan,entry in zip(plans,result['report']) if plan['mode'] in reach_modes
                 and entry['before'] and not entry['accepted']]
        if blocked and not clip.get('armScale') and not any(frame.get('contact') or frame.get('approach') or
                                                           frame.get('cheekContact') for frame in clip['frames']):
            observed=[]
            for plan in blocked:
                for i in range(plan['span'][0],plan['span'][1]+1):
                    row=rows[i]
                    if not row.get('world_z') or abs(row['world_z'][0]-row['world_z'][1])>.10:
                        continue
                    body=(np.asarray(row['body'])[:,:2])*.45/row['width']
                    observed.extend(np.stack((np.linalg.norm(body[2:4]-body[:2],axis=1),
                                              np.linalg.norm(body[4:6]-body[2:4],axis=1)),axis=1))
            if len(observed)>=16:
                cap=1.25 if any(plan['mode']=='transverse-forearm' for plan in blocked) else 1.23
                needed=np.clip(np.percentile(observed,78,axis=0)*.90/[.28,.25],1.,cap)
                if max(needed)>1.07:
                    scaled=run_solver(dict(clip,armScale=needed.round(3).tolist()),False)
                    if (any(report['accepted'] and plan['mode'] in reach_modes
                            for plan,report in zip(plans,scaled['report'])) and
                            not any(report['before'] and not report['accepted']
                                    for report in scaled['report'])):
                        verified=run_solver(scaled['clip'],True)
                        if not any(report['before'] for report in verified['report']):
                            for entry in scaled['report']:
                                entry['armScale']=scaled['clip']['armScale']
                            result=scaled
    if not any(entry['accepted'] for entry in result['report']):
        result['clip'] = clip
    if not preview:
        result['preview'] = None
    return result
