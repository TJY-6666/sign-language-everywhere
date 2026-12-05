"""Find repeated, source-visible index and support-hand relationships."""
from collections import Counter

import numpy as np
from scipy.ndimage import gaussian_filter1d

from bim_image_fit import runs


SUPPORT = [0, 4, 5, 8, 9, 12, 13, 16, 17, 20]
FINGERTIPS = (4, 8, 12, 16, 20)


def shared_hand_targets(rows, claimed=()):
    """Preserve a repeated near-contact and its release without inferring depth from overlap."""
    observed = {}
    for i,row in enumerate(rows):
        pair = row['hands']
        if i in claimed or row['width']<34 or any(not h or not h.get('label_agrees') or h['cost']>.70 for h in pair):
            continue
        body = np.asarray(row['body'])[:,:2]
        scale = np.array([.45,-.45])/row['width']
        center = body[:2].mean(axis=0)
        points = [(np.asarray(h['xy'])-center)*scale for h in pair]
        left,right = points
        if np.linalg.norm(left[0]-right[0])<.110 or min(p[0,1] for p in points)<-.53:
            continue
        # A fingertip can meet a knuckle or a point along another finger.
        pairs = [(a,b) for a in range(21) for b in range(21) if a in FINGERTIPS or b in FINGERTIPS]
        distances = [np.linalg.norm(left[a]-right[b]) for a,b in pairs]
        winner = int(np.argmin(distances))
        observed[i] = (pairs[winner],distances[winner],points,(body[2:4]-center)*scale)

    plans=[]
    close=[i for i,entry in observed.items() if entry[1]<.031]
    supported=set(close)
    for a,b in zip(close,close[1:]):
        if 1<b-a<=3 and not any(i in observed and observed[i][1]>.046 for i in range(a+1,b)):
            supported.update(range(a+1,b))
    for first,last in runs(sorted(supported)):
        anchors=[i for i in close if first<=i<=last]
        if len(anchors)<4 or last-first<3:
            continue
        groups=Counter(tuple(-1 if j==0 else (j-1)//4 for j in observed[i][0]) for i in anchors)
        group,frequency=groups.most_common(1)[0]
        matches=[observed[i][0] for i in anchors if tuple(-1 if j==0 else (j-1)//4 for j in observed[i][0])==group]
        pair=Counter(matches).most_common(1)[0][0]
        usable=[i for i in anchors if np.linalg.norm(observed[i][2][0][pair[0]]-observed[i][2][1][pair[1]])<.043]
        if len(usable)<4 or frequency<.28*len(anchors):
            continue
        # The two sides of a gap may bracket the same near-contact only when they agree.
        spans=runs(sorted(set(usable)|{i for a,b in zip(usable,usable[1:]) if b-a<=3
                                      for i in range(a+1,b) if i not in observed or observed[i][1]<.044}))
        for a,b in spans:
            kept=[i for i in usable if a<=i<=b]
            if len(kept)<4:
                continue
            values=np.asarray([np.stack([observed[i][2][0][pair[0]],observed[i][2][1][pair[1]],*observed[i][3]])
                               for i in kept]).reshape(len(kept),8)
            fitted=np.column_stack([np.interp(range(a,b+1),kept,axis) for axis in values.T]).reshape(-1,4,2)
            fitted=gaussian_filter1d(fitted,.64,axis=0,mode='nearest')
            plans.append(dict(mode='near-hand',span=[a,b],pair=list(pair),observed=kept,
                              positions=fitted[:,:2].tolist(),elbows=fitted[:,2:].tolist()))
    return plans


def platform_targets(rows):
    """Measure a steady supporting hand underneath a separately moving hand."""
    usable = {}
    for i,row in enumerate(rows):
        if row['width']<35:
            continue
        body=np.asarray(row['body'])[:,:2]
        center=body[:2].mean(axis=0)
        scale=np.array([.45,-.45])/row['width']
        pose=(body-center)*scale
        hands=[None if h is None or h['cost']>.84 else
               (np.asarray(h['xy'])-center)*scale for h in row['hands']]
        usable[i]=(pose,hands)
    plans=[]
    for active in (0,1):
        passive=1-active
        sign=1 if passive==0 else -1
        credible = [i for i,(b,pair) in usable.items() if
                    .07<b[active+4,1]-b[passive+4,1]<.43 and
                    .07<sign*(b[passive+2,0]-b[passive+4,0]) and
                    abs(b[passive+2,1]-b[passive+4,1])<.106 and
                    -.50<b[passive+4,1]<-.23 and abs(b[passive+4,0])<.26]
        for first,last in runs(credible):
            if last-first<10:
                continue
            pose=np.array([usable[i][0] for i in range(first,last+1)])
            hold=pose[:,passive+4]
            if np.max(np.ptp(hold,axis=0))>.125:
                continue
            lower=hold.copy()
            lower[:,0]-=.095*sign
            lower[:,1]+=.011
            seen=[]
            palm_direct=[]
            tips_seen={}
            for i in range(first,last+1):
                b,pair=usable[i]
                upper=pair[active]
                below=pair[passive]
                wrist=b[passive+4]
                if below is not None and sign*(wrist[0]-below[12,0])>.085 and abs(wrist[1]-below[12,1])<.070:
                    palm_direct.append((i,below[[5,9,13,17]].mean(axis=0)))
                if upper is None:
                    continue
                tip=upper[[8,12,16,20]].mean(axis=0)
                if (abs(tip[0]-lower[i-first,0])<.21 and -.08<tip[1]-lower[i-first,1]<.24
                        and np.linalg.norm(upper[9]-upper[0])>.045):
                    seen.append((i,np.stack([tip,upper[9]-upper[0],upper[12]-upper[9]])))
                    tips_seen[i]=upper[np.asarray(FINGERTIPS[1:])]
            if len(seen)<6 or seen[-1][0]-seen[0][0]<9:
                continue
            vertical = np.ptp([p[0,1] for _,p in seen])
            if len(palm_direct)<3 and (vertical<.066 or len(seen)<.56*(last-first+1)):
                continue
            if palm_direct:
                frames,positions=zip(*palm_direct)
                from_hands=np.column_stack([np.interp(range(first,last+1),frames,a) for a in np.asarray(positions).T])
                lower=.62*from_hands+.38*lower
            span=[max(first,seen[0][0]-2),min(last,seen[-1][0]+2)]
            select=slice(span[0]-first,span[1]-first+1)
            frames,positions=zip(*seen)
            upper=np.column_stack([np.interp(range(first,last+1),frames,a)
                                   for a in np.asarray(positions).reshape(len(positions),-1).T])
            upper=gaussian_filter1d(upper,.66,axis=0)[select].reshape(-1,3,2)
            touch={}
            for i,palm in palm_direct:
                if i not in tips_seen or not span[0]<=i<=span[1]:
                    continue
                distances=np.linalg.norm(tips_seen[i]-palm,axis=1)
                j=int(np.argmin(distances))
                if distances[j]<.057:
                    touch[i]=dict(digit=FINGERTIPS[1:][j],gap=float(distances[j]),tip=tips_seen[i][j].tolist())
            touch={i:entry for i,entry in touch.items() if sum(abs(i-j)<=3 for j in touch)>=2}
            plans.append(dict(mode='palm-platform',span=span,active=active,
                              lower=gaussian_filter1d(lower,.76,axis=0)[select].tolist(),
                              top=upper.tolist(),
                              wrists=pose[select,4:6].tolist(),elbows=pose[select,2:4].tolist(),
                              observed=[i for i,_ in seen],visible_support=len(palm_direct),touch=touch))
    return plans


def point_contact_targets(rows):
    observed = [{}, {}]
    for i, row in enumerate(rows):
        if row['width'] < 35 or any(h is None or h['cost'] > .78 for h in row['hands']):
            continue
        center = np.asarray(row['body'])[:2, :2].mean(axis=0)
        scale = np.array([.45, -.45]) / row['width']
        image = [(np.asarray(h['xy'])-center)*scale for h in row['hands']]
        space = [np.asarray(h['spatial']) for h in row['hands']]
        for active in (0, 1):
            passive = 1-active
            a, b = image[active], image[passive]
            if np.linalg.norm(a[0]-b[0]) < .105:
                continue
            bones = space[active]
            palm = np.linalg.norm(bones[0]-bones[9])
            proximal, distal = bones[6]-bones[5], bones[8]-bones[6]
            alignment = np.dot(proximal, distal) / max(1, np.linalg.norm(proximal)*np.linalg.norm(distal))
            reach = np.linalg.norm(bones[8]-bones[5])/max(1,palm)
            if alignment < .60 or reach < .66:
                continue
            tip = a[8]
            passive_long = b[9]-b[0]
            if abs(passive_long[0]) > 1.55*abs(passive_long[1]) and tip[1]-a[5,1]>.066:
                marker = a[[0,5,17]].mean(axis=0)
                supporting = b[[0,5,9,13,17]].mean(axis=0)
                if .004 < marker[1]-supporting[1] < .10 and np.linalg.norm(marker-supporting)<.11:
                    observed[active][i] = ('supported-index', 0, marker, supporting, a, b)
                    continue
            distances = np.linalg.norm(b[SUPPORT]-tip,axis=1)
            at = int(np.argmin(distances))
            if distances[at]<.049 and np.dot(tip-a[5], b[SUPPORT[at]]-a[5])>0:
                fingers = np.linalg.norm(bones[[12,16,20]]-bones[[9,13,17]],axis=1)/max(1,palm)
                if np.count_nonzero(fingers<.78)>=1:
                    observed[active][i] = ('point-to-hand', SUPPORT[at], tip, b[SUPPORT[at]], a, b)

    plans = []
    for active, found in enumerate(observed):
        for mode in ('supported-index','point-to-hand'):
            keys = sorted(i for i,row in found.items() if row[0]==mode)
            for inside in zip(keys,keys[1:]):
                first,last=inside
                if 1<last-first<=3 and not any(i in found for i in range(first+1,last)):
                    keys.extend(range(first+1,last))
            for first,last in runs(sorted(keys)):
                support = [i for i in range(first,last+1) if i in found and found[i][0]==mode]
                if len(support)<5 or len(support)<.66*(last-first+1):
                    continue
                pick,times = Counter(found[i][1] for i in support).most_common(1)[0]
                if times<.53*len(support):
                    continue
                source = np.asarray([np.array([row[2], row[3] if row[1]==pick else row[5][pick],
                                              row[4][8],row[4][0],row[5][0]])
                                     for i in support for row in (found[i],)])
                positions = np.column_stack([np.interp(range(first,last+1),support,s) for s in source.reshape(len(source),-1).T])
                positions = gaussian_filter1d(positions,.67,axis=0,mode='nearest').reshape(-1,5,2)
                elbows = []
                for i in support:
                    body = np.asarray(rows[i]['body'])[:,:2]
                    elbows.append(((body[2:4]-body[:2].mean(axis=0))*[.45,-.45]/rows[i]['width']).ravel())
                elbows = np.column_stack([np.interp(range(first,last+1),support,s)
                                          for s in np.asarray(elbows).T]).reshape(-1,2,2)
                plans.append(dict(mode=mode,span=[first,last],active=active,at=pick,
                                  observed=support,positions=positions.tolist(),elbows=elbows.tolist()))
    return plans
