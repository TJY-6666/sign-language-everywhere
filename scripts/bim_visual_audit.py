"""Source-image evidence used for review only; never write motion targets."""
import numpy as np


def add_visual_audit(evidence, observations, chosen, faces, fps):
    face_signals = []
    observed_pair = []
    separated = []
    for i, ((body, _), face, data) in enumerate(zip(observations, faces, evidence)):
        shoulder = np.linalg.norm(body[0, :2] - body[1, :2])
        center = body[:2, :2].mean(axis=0)
        seen = []
        for j, side in enumerate(("left", "right")):
            sample = chosen[j][i]
            visible = sample is not None and bool(observations[i][1][j])
            seen.append(visible)
            if not visible or shoulder < 15:
                continue
            xy = sample[3]
            length = np.linalg.norm(xy[9] - xy[0])
            if length < 5:
                continue
            # Use the same independently observed wrist at every timestamp for motion range.
            data.setdefault("audit_wrist", {})[side] = float((center[1] - xy[0, 1]) / shoulder)
            tips = np.array([4, 8, 12, 16, 20])
            top = int(tips[np.argmin(xy[tips, 1])])
            data.setdefault("outline", {})[side] = [
                float(np.linalg.norm(xy[4] - xy[8]) / length), top,
                float((xy[top - 1, 1] - xy[top, 1]) / length)]
            if face is None:
                continue
            eyes = np.linalg.norm(face[33] - face[263])
            if eyes < 12:
                continue
            mouth = (face[61] + face[291]) / 2
            delta = (xy[top] - mouth) / eyes
            if abs(delta[0]) < 1.65 and -.7 <= delta[1] <= .95:
                data.setdefault("face_height", {})[side] = [top, float(-delta[1])]
        observed_pair.append(all(seen))
        if any(seen) and shoulder >= 15:
            body_heights = (center[1] - body[4:6, 1]) / shoulder
            if np.max(np.abs(body_heights)) < 1.25:
                data["relative_wrist_height"] = float(body_heights[0] - body_heights[1])
        clear = False
        if all(seen) and all(len(candidates) >= 2 for candidates in observations[i][1]):
            a, b = (track[i][3] for track in chosen)
            unit = (np.linalg.norm(a[9]-a[0]) + np.linalg.norm(b[9]-b[0])) / 2
            clear = np.min(np.linalg.norm(a[:, None] - b[None, :], axis=2)) > .65 * unit
        separated.append(clear)
        if face is None:
            face_signals.append(None)
        else:
            width = max(1., np.linalg.norm(face[33] - face[263]))
            face_signals.append([np.linalg.norm(face[13] - face[14]) / width,
                                 np.linalg.norm(face[107] - face[336]) / width])
    # Compare against the opening resting face only when it is stable.
    opening = [v for v in face_signals[:max(3, fps // 3)] if v is not None]
    if len(opening) >= 3 and np.max(np.ptp(opening, axis=0)) < .10:
        rest = np.median(opening, axis=0)
        for data, val in zip(evidence, face_signals):
            if val is not None:
                data["face_change"] = [float(abs(val[0] - rest[0])), float(max(0, rest[1] - val[1]))]
    # Two bounding runs of observed proximity can support a review warning through
    # a short loss of tracking. An observed separation cancels this inference.
    anchors = [i for i, data in enumerate(evidence) if observed_pair[i] and "hands" in data]
    for first, last in zip(anchors, anchors[1:]):
        if (1 < last-first <= fps and not all(observed_pair[first+1:last])
                and not any(separated[first+1:last])):
            for i in range(first+1, last):
                evidence[i]["occluded_hold"] = True
