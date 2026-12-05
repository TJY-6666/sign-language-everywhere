"""Scan locked, pending source frames with local landmark detectors."""
import argparse
import hashlib
import importlib
import json
from pathlib import Path
import subprocess
import sys

import cv2
import mediapipe as mp
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from bim_paired_motion import scan_frame

admission = importlib.import_module('admit-bim-motion')
cv2.setNumThreads(1)
FACE = [33, 263, 61, 291, 152, 199, 50, 101, 280, 330, 136, 150, 365, 379]


def scan_group(sources, target, group, reviews):
    pending = []
    with mp.solutions.pose.Pose(static_image_mode=True,model_complexity=1) as pose, \
         mp.solutions.hands.Hands(static_image_mode=True,model_complexity=0,max_num_hands=2,
                                 min_detection_confidence=.35) as hands:
        for row in group:
            slug = row['id']
            path = target / (slug+'.json')
            source_hash = reviews[slug]['source_sha256']
            if path.exists():
                cache = admission.read(path)
                if cache['source_sha256']==source_hash and len(cache['rows'])==row['count']:
                    continue
            folder = sources/'.work/source'/slug
            observations, digest = [], hashlib.sha256()
            for index in range(row['count']):
                raw = (folder/f'frame{index:03}.jpg').read_bytes()
                digest.update(hashlib.sha256(raw).digest())
                image = cv2.imdecode(np.frombuffer(raw,np.uint8),cv2.IMREAD_COLOR)
                if image is None:
                    raise ValueError(f'Unreadable held source frame: {slug}/{index}')
                observations.append(scan_frame(cv2.cvtColor(image,cv2.COLOR_BGR2RGB),pose,hands))
            if digest.hexdigest()!=source_hash:
                raise ValueError('Source frame hash mismatch: '+slug)
            pending.append((path,folder,observations,source_hash))
            print('ARM TRACKS',slug,len(observations),flush=True)
    with mp.solutions.face_mesh.FaceMesh(static_image_mode=True,max_num_faces=1) as face_mesh:
        for path,folder,observations,source_hash in pending:
            for i, row in enumerate(observations):
                if not any(row['hands']):
                    continue
                image = cv2.imread(str(folder/f'frame{i:03}.jpg'))
                face = face_mesh.process(cv2.cvtColor(image,cv2.COLOR_BGR2RGB)).multi_face_landmarks
                if face:
                    height,width=image.shape[:2]
                    row['face'] = [[face[0].landmark[j].x*width,face[0].landmark[j].y*height] for j in FACE]
            admission.atomic_write(path,json.dumps({'source_sha256':source_hash,'rows':observations},
                                                    separators=(',',':'),allow_nan=False).encode('utf8'))
            print('EVIDENCE',path.stem,len(observations),flush=True)


def run(before, output, library, sources, workers, shard=None):
    rows = admission.read(before/'sample-lock.json')['selected_without_viewing']
    reviews = admission.read(before/'ai-review.json')
    admitted = {p.stem for p in (library/'entries').glob('*.json')}
    pending = [row for row in rows if row['id'] not in admitted and reviews[row['id']]['decision']=='hold']
    output.mkdir(parents=True,exist_ok=True)
    lock = output/'sample-lock.json'
    if shard is not None:
        frozen = admission.read(lock)['selected_without_viewing']
        if frozen != pending:
            raise ValueError('Pending sample lock changed while retrying.')
        scan_group(sources,output/'.work/observations',pending[shard::workers],reviews)
        return
    if lock.exists() and admission.read(lock)['selected_without_viewing'] != pending:
        raise ValueError('Pending library membership changed; use a separate output folder.')
    admission.atomic_write(lock,json.dumps({'selected_without_viewing':pending},indent=2).encode('utf8'))
    jobs = [subprocess.Popen([sys.executable,__file__,before,output,'--library',library,'--sources',sources,
                              '--workers',str(workers),'--shard',str(i)]) for i in range(workers)]
    codes = [job.wait() for job in jobs]
    if any(codes):
        raise RuntimeError('A source scan failed: '+str(codes))
    print('Locked source scans',len(pending),sum(row['count'] for row in pending))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before',type=Path)
    parser.add_argument('output',type=Path)
    parser.add_argument('--library',type=Path,default=Path('models/bim-library/mfd'))
    parser.add_argument('--sources',type=Path)
    parser.add_argument('--workers',type=int,default=6)
    parser.add_argument('--shard',type=int)
    args=parser.parse_args()
    run(args.before,args.output,args.library,args.sources or args.before,args.workers,args.shard)
