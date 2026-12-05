"""Build a self-contained, private-use CPU pilot for Kaggle Notebooks."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_LZMA


ROOT = Path(__file__).resolve().parents[1]
LIBRARY = ROOT / 'models/bim-library/mfd'
WORK = ROOT / 'output/mfd-full'


def audit_files():
    scripts = ROOT / 'scripts'
    avatar = ROOT / 'extension/avatar'
    files = {scripts / name for name in (
        'admit-bim-motion.py', 'check-mfd-local-batch.py', 'performance_review.py', 'reviewed_hand.py',
        'join-bim-clips.mjs', 'mfd-batch/build-library.py', 'mfd-batch/run-auto.py',
        'mfd-batch/capture.cjs', 'mfd-batch/rescan-observations.py',
    )}
    for glob in ('bim-*.mjs', 'bim-*.py', 'bim_*.py', 'check-bim-*.mjs'):
        files.update(scripts.glob(glob))
    for glob in ('*.js', 'assets/*.glb', 'assets/LICENSE', 'vendor/**/*.js', 'vendor/LICENSE'):
        files.update(avatar.glob(glob))
    files.update((ROOT / 'package.json', ROOT / 'package-lock.json'))
    return sorted(files)


def pilot_catalog(size, skipped):
    catalog = json.loads((LIBRARY / 'catalog.json').read_bytes())
    receipts = WORK / 'receipts'
    rows = []
    for row in reversed(catalog['entries']):
        if row['video_status'] != 'Published' or not row['youtube_id'] or row['id'] in skipped:
            continue
        path = receipts / (row['id'] + '.json')
        if path.is_file():
            progress = json.loads(path.read_bytes())
            if progress.get('error') != 'Free disk space is below 1 GiB':
                continue
        rows.append(row)
        if len(rows) == size:
            break
    if len(rows) != size:
        raise ValueError('The remaining queue is smaller than this pilot')
    rows.reverse()
    packed = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()
    return {'source': catalog['source'], 'entry_count': len(rows),
            'parent_catalog_sha256': catalog['entries_sha256'],
            'entries_sha256': hashlib.sha256(packed).hexdigest(), 'entries': rows}


def bundle(catalog):
    output = io.BytesIO()
    with ZipFile(output, 'w', ZIP_LZMA) as archive:
        for file in audit_files():
            member = file.relative_to(ROOT).as_posix()
            data = file.read_bytes()
            if member == 'scripts/mfd-batch/capture.cjs':
                windows = b"channel:'msedge',"
                if data.count(windows) != 1:
                    raise ValueError('Unexpected browser configuration')
                data = data.replace(windows, b"...(process.platform==='win32'?{channel:'msedge'}:{}),")
            archive.writestr(member, data)
        archive.writestr('models/bim-library/mfd/catalog.json', json.dumps(catalog, ensure_ascii=False))
    return output.getvalue()


SETUP = '''import base64, hashlib, io, os, shutil, subprocess, sys, tarfile, urllib.request, zipfile
from pathlib import Path

root = Path('/tmp/bim-mfd-cpu')
root.mkdir(exist_ok=True)
payload = base64.b64decode('PAYLOAD')
assert hashlib.sha256(payload).hexdigest() == 'BUNDLE_HASH'
with zipfile.ZipFile(io.BytesIO(payload)) as bundle:
    bundle.extractall(root)

env = dict(os.environ, MPLBACKEND='Agg', OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='1',
           UV_CACHE_DIR=str(root / 'uv-cache'), UV_PYTHON_INSTALL_DIR=str(root / 'pythons'),
           PLAYWRIGHT_BROWSERS_PATH=str(root / 'browsers'))

def execute(*args):
    subprocess.run([str(x) for x in args], cwd=root, env=env, check=True)

if not shutil.which('uv'):
    execute(sys.executable, '-m', 'pip', 'install', '--quiet', 'uv==0.11.2')
execute('uv', 'venv', '--allow-existing', '--python', '3.10.20', root / '.venv')
python = root / '.venv/bin/python'
execute('uv', 'pip', 'install', '--python', python, 'mediapipe==0.10.21',
        'opencv-contrib-python==4.11.0.86', 'protobuf==4.25.9', 'numpy==1.26.4', 'scipy==1.15.3')

node_version = '24.14.0'
node_name = f'node-v{node_version}-linux-x64'
node = root / node_name / 'bin/node'
if not node.exists():
    source = f'https://nodejs.org/dist/v{node_version}/'
    filename = node_name + '.tar.xz'
    with urllib.request.urlopen(source + 'SHASUMS256.txt', timeout=40) as reply:
        hashes = dict((line.split()[1], line.split()[0]) for line in reply.read().decode().splitlines() if line.strip())
    with urllib.request.urlopen(source + filename, timeout=90) as reply:
        data = reply.read(70 * 1024 * 1024)
    assert hashlib.sha256(data).hexdigest() == hashes[filename]
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:xz') as archive:
        archive.extractall(root, filter='data')
env['PATH'] = str(node.parent) + os.pathsep + env.get('PATH', '')
execute('npm', 'ci', '--omit=dev', '--no-audit', '--no-fund')
command = ['node', 'node_modules/playwright/cli.js', 'install', 'chromium']
if os.geteuid() == 0:
    command.append('--with-deps')
execute(*command)
execute(python, '-c', 'import cv2, mediapipe, numpy, scipy; assert hasattr(mediapipe, "solutions"); print("CPU environment ready")')
'''


RUN = '''import json

catalog = json.loads((root / 'models/bim-library/mfd/catalog.json').read_bytes())
ids = [row['id'] for row in catalog['entries']]
print("MFD pilot:", [(row['id'], row['english']) for row in catalog['entries']], flush=True)
execute(python, '-X', 'utf8', '-u', 'scripts/mfd-batch/build-library.py',
        '--fetch-missing', '--workers', '2', '--retry-errors', '--retry-depth', '--ids', *ids)
'''


OUTPUT = '''work = root / 'output/mfd-full'
library = root / 'models/bim-library/mfd'
final = Path('/kaggle/working')
final.mkdir(exist_ok=True)
progress = json.loads((work / 'progress.json').read_bytes())
assert progress['paid_model_calls'] == 0 and progress['completed']
ready = json.loads((library / 'catalog-ready.json').read_bytes())
with zipfile.ZipFile(final / 'mfd-cpu-pilot-results.zip', 'w', zipfile.ZIP_DEFLATED) as results:
    for name in ('progress.json', 'not-admitted.csv'):
        results.write(work / name, name)
    results.write(library / 'catalog-ready.json', 'catalog-ready.json')
    for id in ids:
        receipt = work / 'receipts' / (id + '.json')
        data = json.loads(receipt.read_bytes())
        results.write(receipt, 'receipts/' + receipt.name)
        if id in ready['entries']:
            entry = root / ready['entries'][id]['entry']
            clip = (entry.parent / json.loads(entry.read_bytes())['clip']).resolve()
            assert clip.parent == (library / 'clips').resolve()
            assert hashlib.sha256(clip.read_bytes()).hexdigest() == data['clip_sha256']
            results.write(entry, 'entries/' + entry.name)
            results.write(clip, 'clips/' + clip.name)
            results.write(root / data['audit'], 'audit/' + receipt.name)
        elif data['state'] == 'hold':
            motion = root / data['motion']
            assert hashlib.sha256(motion.read_bytes()).hexdigest() == data['clip_sha256']
            results.write(motion, 'held/' + receipt.name)
            results.write(root / data['audit'], 'audit/' + receipt.name)
print(json.dumps(progress, indent=2))
for id in ids:
    receipt = json.loads((work / 'receipts' / (id + '.json')).read_bytes())
    print(id, receipt['english'], receipt['state'], receipt.get('gates') or receipt.get('error') or '')
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--count', type=int, choices=range(1, 31), default=6)
    parser.add_argument('--output', type=Path, default=ROOT / 'output/mfd-kaggle/mfd-cpu-pilot.ipynb')
    parser.add_argument('--exclude', nargs='*', default=[])
    parser.add_argument('--assignment-output', type=Path)
    args = parser.parse_args()
    catalog = pilot_catalog(args.count, set(args.exclude))
    data = bundle(catalog)
    setup = SETUP.replace('PAYLOAD', base64.b64encode(data).decode()).replace('BUNDLE_HASH', hashlib.sha256(data).hexdigest())
    intro = ('# MFD CPU pilot\n\nKeep this notebook and its output private. '
             'Use Internet On and Accelerator None. The clips are fetched from their public source pages, '
             'converted on CPU, and checked using the existing local acceptance rules. '
             'The final ZIP contains the results, with only passing animations exported.\n')
    cells = [dict(cell_type='markdown', metadata={}, source=intro.splitlines(keepends=True))]
    for code in (setup, RUN, OUTPUT):
        compile(code, '<notebook cell>', 'exec')
        cells.append(dict(cell_type='code', metadata={}, execution_count=None, outputs=[],
                          source=code.splitlines(keepends=True)))
    notebook = dict(nbformat=4, nbformat_minor=4, cells=cells,
                    metadata=dict(kernelspec=dict(display_name='Python 3', language='python', name='python3')))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(notebook, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    if args.assignment_output:
        args.assignment_output.write_text(json.dumps({
            'catalog_sha256': catalog['parent_catalog_sha256'],
            'shard_sha256': catalog['entries_sha256'],
            'ids': [row['id'] for row in catalog['entries']],
        }, indent=2) + '\n', encoding='utf-8')
    print(args.output)
    for row in catalog['entries']:
        print(row['id'], row['english'])


if __name__ == '__main__':
    main()
