"""Local evidence for a hand leaving the mouth and for visible mouth actions."""
import numpy as np

from bim_image_fit import runs


def face_axes(face):
    eyes = face[:2].mean(axis=0)
    lips = face[2:4].mean(axis=0)
    scale = np.array([np.linalg.norm(face[1] - face[0]), lips[1] - eyes[1]])
    return lips, scale


def release_targets(rows):
    targets = []
    for column, side in enumerate(('left', 'right')):
        positions = {}
        for i, row in enumerate(rows):
            hand = row['hands'][column]
            if not hand or hand['cost'] > .49 or not row.get('face') or row['width'] < 30:
                continue
            lips, scale = face_axes(np.asarray(row['face']))
            if min(scale) < 14:
                continue
            xy = np.asarray(hand['xy'])
            other = row['hands'][1-column]
            if other and np.min(np.linalg.norm(xy[:, None] - np.asarray(other['xy'])[None], axis=2)) < .10*row['width']:
                continue
            body = np.asarray(row['body'])[:, :2]
            elbow = (body[column+2] - body[:2].mean(axis=0)) * [.45, -.45] / row['width']
            positions[i] = ((xy - lips) / scale, elbow)
        for first, last in runs(sorted(positions)):
            cursor = first + 2
            while cursor <= last - 3:
                preceding = np.stack([positions[i][0] for i in range(cursor-2, cursor+1)])
                # Use the same finger for the approach and release, not whichever is lowest.
                tips = [8, 12, 16, 20]
                point = min(tips, key=lambda j: np.median(np.linalg.norm(preceding[:, j], axis=1)))
                anchor = np.median(preceding[:, point], axis=0)
                wrist = np.median(preceding[:, 0, 1])
                if abs(anchor[0]) > .82 or not -.70 <= anchor[1] <= .52:
                    cursor += 1
                    continue
                departures = []
                for i in range(cursor+1, min(last, cursor+8)+1):
                    hand = positions[i][0]
                    if (hand[point, 1] - anchor[1] >= .26 and hand[0, 1] - wrist >= .07
                            and abs(hand[point, 0]) <= 1.48):
                        departures.append(i)
                sustained = next(((start, stop) for start, stop in runs(departures)
                                  if stop - start >= 2), None)
                if sustained is None:
                    cursor += 1
                    continue
                start, stop = sustained
                if start > cursor+3:
                    cursor += 1
                    continue
                begin, end = max(first, start-2), min(last, stop+2)
                targets.extend(dict(index=i, side=side, point=point, region='mouth-release',
                                    offset=(positions[i][0][point]*[1, -1]).tolist(),
                                    elbow=[*positions[i][1], .8],
                                    weight=min(1., (i-begin+1)/3, (end-i+1)/3),
                                    release=[start, stop]) for i in range(begin, end+1))
                cursor = end+2
    return targets


def mouth_aperture(landmarks, row):
    """A normalized opening is evidence only when the lips are visible."""
    lips, scale = face_axes(landmarks[[33, 263, 61, 291]])
    width = np.linalg.norm(landmarks[61] - landmarks[291])
    if min(scale) < 16 or width < 20 or np.linalg.norm(lips-landmarks[1]) > .85*scale[0]:
        return None
    for hand in row['hands']:
        if not hand:
            continue
        xy = np.asarray(hand['xy'])
        margin = .11*width
        if np.all(lips > xy.min(axis=0)-margin) and np.all(lips < xy.max(axis=0)+margin):
            return None
    opening = np.median([landmarks[lower, 1] - landmarks[upper, 1]
                         for upper, lower in [(13, 14), (82, 87), (312, 317)]])
    return max(0., float(opening / width))


def mouth_segments(samples):
    """Find sustained openings beyond a visible closed-mouth baseline."""
    known = [value for value in samples if value is not None]
    if len(known) < 7:
        return []
    neutral = float(np.percentile(known, 20))
    cutoff = max(.12, neutral+.095)
    return [(start, stop) for start, stop in runs(i for i, value in enumerate(samples)
            if value is not None and value >= cutoff) if stop-start >= 2]


def apply_required_mouth(frames, samples, evidence, source_hash):
    """Existing source review supplies necessity; Face Mesh supplies visible timing."""
    if (not evidence or evidence.get('source_sha256') != source_hash or evidence.get('required') is not True
            or not evidence.get('reason', '').strip()):
        return []
    edits = []
    for start, stop in mouth_segments(samples):
        if not any(a <= start and stop <= b for a, b in evidence.get('spans', [])):
            continue
        for index in range(start, stop+1):
            fade = min(1., (index-start+1)/3, (stop-index+1)/3)
            frames[index]['mouthOpen'] = round(fade*np.clip((samples[index]-.06)/.30, 0, 1), 4)
            if any(a <= index <= b for a, b in evidence.get('visible_tongue_spans', [])):
                frames[index]['tongueOut'] = frames[index]['mouthOpen']
        edits.append([start, stop])
    return edits
