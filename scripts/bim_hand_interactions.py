"""Measure eye cups, layered hands and joined hands travelling together."""
import numpy as np
from scipy.ndimage import gaussian_filter1d

from bim_image_fit import runs


TIPS = [8,12,16,20]


def interaction_targets(rows):
    body = {}
    tracked = {}
    eye_cups = {}
    at_eyes = set()
    ring_starts = []
    for i, row in enumerate(rows):
        if row['width'] < 32:
            continue
        points = np.asarray(row['body'])[:, :2]
        center = points[:2].mean(axis=0)
        scale = np.array([.45, -.45])/row['width']
        body[i] = (points-center)*scale
        pair = [None if h is None or h['cost'] > 1.02 else (np.asarray(h['xy'])-center)*scale
                for h in row['hands']]
        tracked[i] = pair
        if not all(hand is not None for hand in pair):
            continue
        if row.get('face') is not None:
            eyes = ((np.asarray(row['face'])[:2]-center)*scale)[::-1]
            distance = np.linalg.norm(eyes[0]-eyes[1])
            if .09 < distance < .31 and all(np.linalg.norm(h[9]-eye)<.58*distance
                                           and h[0,1] > eye[1]-.94*distance for h,eye in zip(pair,eyes)):
                at_eyes.add(i)
            if .09 < distance < .31 and all(
                    side*(h[9, 0]-eye[0]) > .14*distance
                    and h[4, 1] < eye[1]-.09*distance and h[8, 1] > eye[1]+.08*distance
                    and abs(h[4, 0]-eye[0]) < .60*distance and abs(h[8, 0]-eye[0]) < .60*distance
                    and np.linalg.norm(h[4]-h[8]) < .92*distance
                    for h, eye, side in zip(pair, eyes, (1,-1))):
                eye_cups[i] = [[((point-eye)/distance).tolist() for point in h] for h,eye in zip(pair,eyes)]
        if all(-.37 < h[0,1] < -.08 and np.linalg.norm(h[4]-h[8]) < .044 for h in pair):
            a,b = [h[[4,8]].mean(axis=0) for h in pair]
            if np.linalg.norm(a-b) < .092 and max(abs(a[0]),abs(b[0])) < .12:
                ring_starts.append(i)

    plans = []
    for first,last in runs(sorted(at_eyes)):
        verified = [i for i in range(first,last+1) if i in eye_cups]
        if len(verified) < 5 or last-first < 5 or verified[-1]-verified[0] < last-first-6:
            continue
        templates = np.median([eye_cups[i] for i in verified],axis=0)
        plans.append(dict(mode='eye-cups', span=[verified[0],verified[-1]], shape=templates.tolist()))

    def wrists(i):
        return body[i][4:6]

    # Palm-over-palm hides the support hand. Infer its anchor only when the source
    # shows a stable support, a distinct incoming hand, then a sustained visible layer.
    for active in (0,1):
        support = 1-active
        sign = 1 if active==0 else -1
        near = [i for i in body if .17 < wrists(i)[0,0]-wrists(i)[1,0] < .345
                and all(-.43 < y < -.075 for y in wrists(i)[:,1])
                and abs(wrists(i)[0,1]-wrists(i)[1,1]) < .15]
        for first,last in runs(near):
            lead = [i for i in range(max(0,first-10),first) if i in body]
            if last-first < 9 or len(lead)<5:
                continue
            early = np.median([wrists(i) for i in lead[:4]],axis=0)
            held = np.median([wrists(i) for i in range(first,last+1)],axis=0)
            if (sign*(early[active,0]-held[active,0]) < .105
                    or np.linalg.norm(early[support]-held[support]) > .086
                    or held[active,1]-early[active,1] < .054):
                continue
            supporters = [tracked[i][support] for i in lead if tracked[i][support] is not None]
            front = []
            for i in range(first,last+1):
                h,under = tracked[i][active],tracked[i][support]
                if (h is not None and under is None and abs(h[TIPS,0].mean()) < .11
                        and h[TIPS,1].mean() < h[0,1]-.08):
                    front.append(i)
            if len(supporters)<3 or len(front)<3:
                continue
            visible = np.median([tracked[i][active] for i in front],axis=0)
            center = visible[[9,10,11,12]].mean(axis=0)
            along = visible[12]-visible[9]
            width = np.linalg.norm(visible[5]-visible[17])
            if np.linalg.norm(along)<.054:
                continue
            plans.append(dict(mode='stacked-palms',span=[first,last],active=active,
                              center=center.tolist(),
                              along=(along/np.linalg.norm(along)).tolist(),
                              width=float(width),
                              wrists=smooth_wrists(body,first,last),observed=front))

    for first,last in runs([i for i in body if all(-.40 < y < -.085 for y in wrists(i)[:,1])
                            and .17 < wrists(i)[0,0]-wrists(i)[1,0] < .36
                            and abs(wrists(i)[0,1]-wrists(i)[1,1]) < .075]):
        starts = [i for i in ring_starts if first <= i <= last]
        if len(starts) < 4 or not any(b-a>=2 for a,b in runs(starts)):
            continue
        first = starts[0]
        path = np.asarray(smooth_wrists(body,first,last))
        y = path[:,:,1].mean(axis=1)
        drops = [i for i in range(3,len(y)) if max(y[max(0,i-8):i])-y[i] > .075]
        if not drops:
            continue
        if not all(any(tracked[i][j] is not None for i in starts) for j in (0,1)):
            continue
        centers = []
        fingers = {}
        known_offsets = [[] for _ in range(2)]
        for i in starts:
            er = [p[[4,8],0].mean() for p in tracked[i]]
            midpoint = np.mean(er)
            for j in (0,1):
                known_offsets[j].append(er[j]-midpoint)
        ring_offset = [np.median(samples) for samples in known_offsets]
        for i in range(first,last+1):
            pair = tracked[i]
            core = [p[[4,8],0].mean()-ring_offset[j] for j,p in enumerate(pair) if p is not None
                    and np.linalg.norm(p[4]-p[8]) < .065 and abs(p[[4,8],0].mean()) < .11]
            wrist_center = path[i-first,:,0].mean()
            centers.append(float(.68*np.mean(core)+.32*wrist_center if core else wrist_center))
            observed = []
            for p in pair:
                if p is None:
                    continue
                levels = p[[12,16,20],1]-p[[4,8],1].mean()
                if (np.max(np.abs(levels)) < .145 and np.max(np.diff(levels)) < .032
                        and levels[0] < (.012 if y[i-first]<-.285 else .038)):
                    observed.append(levels)
            if observed:
                fingers[i] = np.median(observed,axis=0)
        if len(fingers)<5:
            continue
        known = sorted(fingers)
        values = np.asarray([fingers[i] for i in known])
        offsets = np.column_stack([np.interp(range(first,last+1),known,values[:,j]) for j in range(3)])
        plans.append(dict(mode='joined-descent',span=[first,last],wrists=path.tolist(),
                          center_x=gaussian_filter1d(centers,1.42).tolist(),observed=starts,
                          fingertip_y=gaussian_filter1d(offsets,.95,axis=0,mode='nearest').tolist(),
                          descents=[first+i for i in drops]))
    return plans


def smooth_wrists(body, first, last):
    return gaussian_filter1d(np.asarray([body[i][4:6] for i in range(first,last+1)]),.78,
                             axis=0,mode='nearest').tolist()


