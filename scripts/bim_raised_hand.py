"""Locate a sustained hand path above either shoulder relative to the face."""
import numpy as np
from scipy.ndimage import gaussian_filter1d

from bim_image_fit import runs


def face_landmark_targets(rows):
    """Track a specific visible fingertip relative to the lip corner or chin."""
    planned=[]
    refs=[2,3,4]
    tips=[4,8,12,16,20]
    for n,side in enumerate(('left','right')):
        entries={}
        for i,row in enumerate(rows):
            hand=row['hands'][n]
            if hand is None or hand['cost']>.59 or not row.get('face') or row['width']<35:
                continue
            face=np.asarray(row['face'])
            scale=np.linalg.norm(face[0]-face[1])
            if scale<20:
                continue
            p=np.asarray(hand['xy'])
            body=np.asarray(row['body'])[:,:2]
            if np.linalg.norm(body[4+n]-p[0])>.26*row['width']:
                continue
            distances=np.linalg.norm(p[tips,None,:]-face[refs][None,:,:],axis=-1)/scale
            j,k=np.unravel_index(np.argmin(distances),distances.shape)
            point,ref=tips[j],refs[k]
            if distances[j,k]>(.39 if ref==4 else .29):
                continue
            if ref==4 and p[point,1]<face[4,1]-.15*scale:
                continue
            if ref!=4 and abs(face[ref,0]-p[point,0])>.24*scale:
                continue
            other=row['hands'][1-n]
            if other is not None and np.min(np.linalg.norm(np.asarray(other['xy'])[tips]-p[point],axis=1))<.37*scale:
                continue
            delta=(p[point]-face[ref])*[1/scale,-1/scale]
            ex,ey=(body[n+2]-body[:2].mean(axis=0))*[.45,-.45]/row['width']
            entries[i]=(point,ref,np.array([*delta,ex,ey]))
        for (point,ref) in sorted({info[:2] for info in entries.values()}):
            indices=sorted(i for i,item in entries.items() if item[:2]==(point,ref))
            sequence={i:entries[i][2] for i in indices}
            for a,b in zip(indices,indices[1:]):
                if 1<b-a<=3 and np.linalg.norm(sequence[a][:2]-sequence[b][:2])<.30:
                    for i in range(a+1,b):
                        t=(i-a)/(b-a)
                        sequence[i]=sequence[a]*(1-t)+sequence[b]*t
            for a,b in runs(sorted(sequence)):
                if b-a<4 or sum(a<=i<=b for i in indices)<4:
                    continue
                smooth=gaussian_filter1d([sequence[i] for i in range(a,b+1)],.73,axis=0,mode='nearest')
                for i,(x,y,ex,ey) in enumerate(smooth,a):
                    weight=min(1.,(i-a+1)/3,(b-i+1)/3)
                    planned.append(dict(index=i,side=side,region='face-landmark',reference=ref,
                                        point=point,offset=[float(x),float(y)],weight=weight,
                                        elbow=[float(ex),float(ey),.78]))
    return planned


def raised_targets(rows):
    planned = []
    for n,side in enumerate(('left','right')):
        kept = {}
        for i,row in enumerate(rows):
            h = row['hands'][n]
            if h is None or h['cost']>.67 or not row.get('face') or row['width']<35:
                continue
            face = np.asarray(row['face'])
            eye, mouth = face[:2].mean(axis=0), face[2:4].mean(axis=0)
            span = np.linalg.norm(face[0]-face[1])
            height = mouth[1]-eye[1]
            if span < 20 or height < 12:
                continue
            xy = np.asarray(h['xy'])
            body = np.asarray(row['body'])[:,:2]
            wrist = xy[0]
            if (xy[[4,8,12,16,20],1].min()>eye[1]+.55*height or
                    not .72*span<abs(wrist[0]-eye[0])<3.6*span or
                    wrist[1]>mouth[1]+1.2*height):
                continue
            if np.linalg.norm(body[4+n]-wrist)>.26*row['width']:
                continue
            thumb = (xy[4]-eye)*[1/span,-1/height]
            tips = (xy[[8,12,16,20],1]-eye[1])/-height
            by_temple = .60<abs(thumb[0])<1.10 and -.47<thumb[1]<.26 and np.min(tips)>.27
            x,y = ((xy[4] if by_temple else wrist)-eye)*[1/span,-1/height]
            elbow = (body[n+2]-body[:2].mean(axis=0))*[.45,-.45]/row['width']
            kept[i] = (4 if by_temple else 0,(*elbow,x,y))
        for point in (0,4):
            for first,last in runs(sorted(i for i,entry in kept.items() if entry[0]==point)):
                if last-first<5:
                    continue
                values = gaussian_filter1d(np.array([kept[i][1] for i in range(first,last+1)]),.70,axis=0,mode='nearest')
                for i,(ex,ey,x,y) in enumerate(values,first):
                    weight = min(1.,(i-first+1)/4,(last-i+1)/4)
                    planned.append(dict(index=i,side=side,region='raised-hand',point=point,
                                        offset=[float(x)*(.74 if point==4 else .84),float(y)],
                                        weight=weight,elbow=[float(ex),float(ey),.70]))
    return planned


def face_sweep_targets(rows):
    """Find a nearly vertical hand sweeping across face level."""
    planned=[]
    for n,side in enumerate(('left','right')):
        tracked={}
        for i,row in enumerate(rows):
            hand=row['hands'][n]
            if hand is None or hand['cost']>.74 or not row.get('face') or row['width']<35:
                continue
            face=np.asarray(row['face'])
            eye,mouth=face[:2].mean(axis=0),face[2:4].mean(axis=0)
            width=np.linalg.norm(face[0]-face[1])
            height=eye[1]-mouth[1]
            if width<20 or height>-12:
                continue
            points=np.asarray(hand['xy'])
            anchor=points[9]
            tip=points[12]
            x,y=(anchor-eye)*[1/width,1/height]
            if abs(x)>1.95 or not -1.45<y<.72 or tip[1]>anchor[1]-.53*abs(height):
                continue
            if np.max(np.abs(points[[8,12,16],0]-points[9,0]))>.64*width:
                continue
            body=np.asarray(row['body'])
            elbow=(body[2+n,:2]-body[:2,:2].mean(axis=0))*[.45,-.45]/row['width']
            tracked[i]=np.array([x,y,*elbow])
        observed=sorted(tracked)
        if len(observed)<6:
            continue
        for a,b in zip(observed,observed[1:]):
            if 1<b-a<=4 and abs(tracked[a][0]-tracked[b][0])<1.68:
                for i in range(a+1,b):
                    t=(i-a)/(b-a)
                    tracked[i]=(1-t)*tracked[a]+t*tracked[b]
        for a,b in runs(sorted(tracked)):
            if b-a<5:
                continue
            path=gaussian_filter1d(np.array([tracked[i] for i in range(a,b+1)]),.63,axis=0,mode='nearest')
            if np.min(path[:,0])>-.40 or np.max(path[:,0])<.27:
                continue
            for i,(x,y,ex,ey) in enumerate(path,a):
                weight=min(1.,(i-a+1)/4,(b-i+1)/4)
                planned.append(dict(index=i,side=side,region='face-sweep',point=9,
                                    offset=[float(x)*.73,float(y)],weight=weight,
                                    elbow=[float(ex),float(ey),.76]))
    return planned


def central_face_targets(rows):
    """Track the palm under the eyes even when the closest fingertip changes."""
    targets=[]
    for n,side in enumerate(('left','right')):
        samples={}
        for i,row in enumerate(rows):
            hand=row['hands'][n]
            face=np.asarray(row.get('face') or [])
            if not hand or hand['cost']>.58 or len(face)<6 or row['width']<35:
                continue
            points=np.asarray(hand['xy'])
            eyes=face[:2].mean(axis=0)
            mouth=face[2:4].mean(axis=0)
            span=np.linalg.norm(face[0]-face[1])
            rise=mouth[1]-eyes[1]
            if span<20 or rise<12:
                continue
            body=np.asarray(row['body'])[:,:2]
            if np.linalg.norm(points[0]-body[4+n])>.26*row['width']:
                continue
            x,y=(points[9]-eyes)*[1/span,-1/rise]
            fingertips=points[[4,8,12,16,20]]
            near=np.linalg.norm((fingertips[:,None,:]-face[None,2:6,:])/span,axis=-1)
            if abs(x)>1.23 or not -2.15<y<.13 or min(near.min(axis=1))>.64:
                continue
            elbow=(body[n+2]-body[:2].mean(axis=0))*[.45,-.45]/row['width']
            samples[i]=np.array([x,y,*elbow])
        direct=sorted(samples)
        for a,b in zip(direct,direct[1:]):
            if 1<b-a<=3 and np.linalg.norm(samples[a][:2]-samples[b][:2])<.60:
                for i in range(a+1,b):
                    t=(i-a)/(b-a)
                    samples[i]=samples[a]*(1-t)+samples[b]*t
        for a,b in runs(sorted(samples)):
            if b-a<6 or sum(a<=i<=b for i in direct)<6:
                continue
            path=gaussian_filter1d(np.array([samples[i] for i in range(a,b+1)]),.64,axis=0,mode='nearest')
            for i,(x,y,ex,ey) in enumerate(path,a):
                targets.append(dict(index=i,side=side,region='central-face',point=9,
                                    offset=[float(x),float(y)],weight=min(1.,(i-a+1)/4,(b-i+1)/4),
                                    elbow=[float(ex),float(ey),.76]))
    return targets


def brow_pair_targets(rows):
    """Keep both inner fingertips on the observed forehead line during a held pose."""
    chosen={}
    for i,row in enumerate(rows):
        face=np.asarray(row.get('face') or [])
        hands=row['hands']
        if len(face)<4 or row['width']<35 or any(not h or h['cost']>.52 for h in hands):
            continue
        eyes=face[:2].mean(axis=0)
        span=np.linalg.norm(face[0]-face[1])
        rise=face[2:4,1].mean()-eyes[1]
        if span<20 or rise<12:
            continue
        points=np.asarray([h['xy'] for h in hands])
        scaled=(points-eyes)*[1/span,-1/rise]
        side=np.array([1,-1])
        tips=scaled[:,8]
        if (np.any(side*scaled[:,0,0]<.78) or np.any(side*tips[:,0]<.12)
                or np.any(side*tips[:,0]>.69) or np.any(tips[:,1]<.21) or np.any(tips[:,1]>1.05)
                or np.ptp(tips[:,1])>.42 or np.any(tips[:,1]-scaled[:,0,1]<.19)):
            continue
        body=np.asarray(row['body'])[:,:2]
        elbows=(body[2:4]-body[:2].mean(axis=0))*[.45,-.45]/row['width']
        chosen[i]=np.c_[tips,elbows]
    targets=[]
    for a,b in runs(sorted(chosen)):
        if b-a<5:
            continue
        path=gaussian_filter1d(np.array([chosen[i] for i in range(a,b+1)]),.62,axis=0,mode='nearest')
        for i,values in enumerate(path,a):
            for side,(x,y,ex,ey) in zip(('left','right'),values):
                targets.append(dict(index=i,side=side,region='brow-pair',point=8,
                                    offset=[float(x),float(y)],weight=min(1.,(i-a+1)/4,(b-i+1)/4),
                                    elbow=[float(ex),float(ey),.76]))
    return targets
