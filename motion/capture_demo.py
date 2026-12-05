"""Offline capture of Lesson 01's teacher. No neural text-to-sign generation."""
import argparse
import hashlib
import json
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from select_demo import select_tracks

POSE_IDS = [11, 12, 13, 14, 15, 16]
REST = np.array([[.225, 1.3, 0], [-.225, 1.3, 0], [.35, 1.05, 0], [-.35, 1.05, 0], [.42, .82, .08], [-.42, .82, .08]])


def basis(pose):
    across = pose[0] - pose[1]
    across[1] = 0
    norm = np.linalg.norm(across)
    if norm < .05:
        return np.eye(3)
    across /= norm
    return np.stack([across, [0., 1., 0.], np.cross(across, [0., 1., 0.])], axis=1)


def hand_points(landmarks, width, height, rotation):
    if landmarks is None:
        return None
    points = np.array([[p.x * width, -p.y * height, -p.z * width] for p in landmarks.landmark])
    points -= points[0]
    scale = np.linalg.norm(points[9])
    if not np.isfinite(points).all() or scale < 8:
        return None
    return np.round(points @ rotation / scale, 5).tolist()


def captions(path):
    result = []
    for event in json.loads(path.read_text(encoding='utf8')).get('events', []):
        start = event.get('tStartMs', 0) / 1000
        end = min(300, start + event.get('dDurationMs', 0) / 1000)
        text = ''.join(segment.get('utf8', '') for segment in event.get('segs', [])).strip()
        if start < 300 and end > start and text:
            result.append({'start': start, 'end': end, 'text': text})
    return result


def fill_short_gaps(frames, key):
    count = 0
    start = None
    for index, frame in enumerate(frames):
        if frame[key] is None:
            if start is None:
                start = index
            continue
        if start is not None and start > 0 and index - start <= 3:
            a, b = np.array(frames[start - 1][key]), np.array(frame[key])
            for j in range(start, index):
                frames[j][key] = np.round(a + (b - a) * (j - start + 1) / (index - start + 1), 5).tolist()
                count += 1
        start = None
    return count


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--video', type=Path, required=True)
    parser.add_argument('--captions', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--seconds', type=float, default=300)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    args.evidence.mkdir(parents=True, exist_ok=True)
    cap = cv2.VideoCapture(str(args.video))
    assert cap.isOpened(), 'Source video cannot decode'
    fps = cap.get(cv2.CAP_PROP_FPS)
    assert abs(fps - 20) < .01, f'Convert source to 20 fps first: {fps}'
    assert cap.get(cv2.CAP_PROP_FRAME_COUNT) / fps >= args.seconds - .1, 'Source is shorter than requested'
    frames, found = [], {'pose': 0, 'left': 0, 'right': 0}
    rotation = np.eye(3)
    drawing = mp.solutions.drawing_utils
    with mp.solutions.holistic.Holistic(model_complexity=1, smooth_landmarks=True, min_detection_confidence=.5, min_tracking_confidence=.5) as tracker:
        for index in range(round(args.seconds * fps)):
            ok, image = cap.read()
            assert ok, f'Decode stopped at frame {index}'
            # Fixed teacher ROI excludes the student; the original video remains private input.
            crop = image[:, round(image.shape[1] * .45):]
            crop.flags.writeable = False
            result = tracker.process(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
            crop.flags.writeable = True
            pose = REST.copy()
            tracked = result.pose_world_landmarks is not None
            if tracked:
                pose = np.array([[result.pose_world_landmarks.landmark[j].x, -result.pose_world_landmarks.landmark[j].y, -result.pose_world_landmarks.landmark[j].z] for j in POSE_IDS])
                rotation = basis(pose)
                found['pose'] += 1
                pose = pose @ rotation
            width, height = crop.shape[1], crop.shape[0]
            left = hand_points(result.left_hand_landmarks, width, height, rotation)
            right = hand_points(result.right_hand_landmarks, width, height, rotation)
            found['left'] += left is not None
            found['right'] += right is not None
            frames.append({'pose': np.round(pose, 5).tolist(), 'left': left, 'right': right, 'tracked': tracked})
            if index % 300 == 100:
                for landmarks in [result.left_hand_landmarks, result.right_hand_landmarks]:
                    drawing.draw_landmarks(crop, landmarks, mp.solutions.holistic.HAND_CONNECTIONS)
                drawing.draw_landmarks(crop, result.pose_landmarks, mp.solutions.holistic.POSE_CONNECTIONS)
                cv2.imwrite(str(args.evidence / f'tracking-{index / 20:06.2f}.jpg'), crop)
            if index % 400 == 0:
                print(f'Captured {index // 20}/{args.seconds:g}s; tracked {found}', flush=True)
    cap.release()
    filled = {key: fill_short_gaps(frames, key) for key in ['left', 'right']}
    assert frames and all(np.isfinite(np.asarray(frame['pose'])).all() for frame in frames)
    frames.append(frames[-1])
    chunks = []
    for start in range(0, round(args.seconds), 15):
        end = min(args.seconds, start + 15)
        filename = f'part-{start // 15:02}.json'
        clip = {'format': 'landmarks-v1', 'fps': 20, 'frames': frames[start * 20:round(end * 20) + 1]}
        assert 2 <= len(clip['frames']) <= 301
        (args.output / filename).write_text(json.dumps(clip, separators=(',', ':')), encoding='utf8')
        chunks.append({'file': filename, 'start': start, 'end': end})
    report = {'source': 'https://www.youtube.com/watch?v=DaMjr4AfYA0', 'teacher': 'Dr. Bill Vicars, ASL University / Lifeprint', 'seconds': args.seconds, 'fps': 20, 'frames': len(frames) - 1, 'detectedFrames': found, 'interpolatedShortGaps': filled, 'sourceVideoSha256': hashlib.file_digest(args.video.open('rb'), 'sha256').hexdigest() if hasattr(hashlib, 'file_digest') else hashlib.sha256(args.video.read_bytes()).hexdigest(), 'linguisticallyReviewed': False, 'limits': 'Teacher performance capture, not translation of every English subtitle. Occluded hands may be absent. Retargeted handshape, depth and facial grammar are not independently verified.'}
    (args.evidence / 'capture-report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    if args.seconds == 300:
        timeline = {'version': 1, 'videoId': 'DaMjr4AfYA0', 'start': 0, 'end': 300, 'fps': 20, 'chunks': chunks, 'cues': captions(args.captions), 'attribution': report['teacher'], 'sourceUrl': report['source'], 'linguisticallyReviewed': False}
        (args.output / 'timeline.json').write_text(json.dumps(timeline, separators=(',', ':')), encoding='utf8')
        print(json.dumps(select_tracks(args.output, args.output)), flush=True)
    print(json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
