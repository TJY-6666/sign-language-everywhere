"""Keep one private CPU notebook running and import its verified motions."""

import argparse
import importlib
import json
from pathlib import Path
import re
import subprocess
import sys
from time import sleep
from zipfile import ZipFile


batch = importlib.import_module('build-library')
ROOT = batch.ROOT
WORK = ROOT / 'output/mfd-kaggle'
NOTEBOOK = 'mfd-cpu-shard.ipynb'
RESULT = 'mfd-cpu-pilot-results.zip'
READY = batch.LIBRARY / 'catalog-ready-kaggle.json'
PACKAGER = ROOT / 'scripts/package-mfd-kaggle.py'
RECEIVER = Path(__file__).with_name('receive-kaggle.ps1')


def assignment(path):
    return set(batch.storage.read(path)['ids']) if path.is_file() else set()


def update_ready_index(catalog):
    rows = {row['id']: row for row in catalog['entries']}
    rules = batch.audit.rule_digest()
    entries = {}
    for path in (batch.LIBRARY / 'entries').glob('mfd-*.json'):
        row = rows.get(path.stem)
        receipt_path = batch.WORK / 'receipts' / path.name
        if row is None or not receipt_path.is_file():
            continue
        receipt = batch.storage.read(receipt_path)
        if receipt.get('execution') != 'kaggle' or receipt['state'] != 'local pass':
            continue
        verified = batch.existing_receipt(row, rules)
        entries[path.stem] = {key: verified[key] for key in ('entry', 'clip_sha256')}
    batch.save(READY, {'catalog_sha256': catalog['entries_sha256'], 'entries': entries})
    print(f'Kaggle verified library entries: {len(entries)}', flush=True)


def push(kaggle, folder, owner, date, number):
    name = f'mfd-bim-cpu-continuation-{number:02d}-{date}'
    kernel = f'{owner}/{name}'
    metadata = {'id': kernel, 'title': name, 'code_file': NOTEBOOK, 'language': 'python',
                'kernel_type': 'notebook', 'is_private': True, 'enable_gpu': False,
                'enable_tpu': False, 'enable_internet': True, 'dataset_sources': [],
                'competition_sources': [], 'kernel_sources': [], 'model_sources': []}
    batch.save(folder / 'kernel-metadata.json', metadata)
    result = subprocess.run([kaggle, 'kernels', 'push', '-p', folder], cwd=ROOT,
                            encoding='utf-8', errors='replace', capture_output=True)
    report = result.stdout + result.stderr
    (folder / 'push.log').write_text(report, encoding='utf-8')
    if result.returncode:
        raise RuntimeError(f'Kaggle did not accept {folder.name}; see push.log')
    return kernel_version(folder)


def kernel_version(folder):
    push = (folder / 'push.log').read_text(encoding='utf-8-sig')
    version = re.search(r'Kernel version ([1-9][0-9]*) successfully pushed', push)
    kernel = re.search(r'https://www\.kaggle\.com/code/([\w-]+/[\w-]+)', push)
    if not version or not kernel:
        raise ValueError(f'Kaggle did not return a version for {folder.name}')
    return f'{kernel.group(1)}/{version.group(1)}'


def receive(folder, version):
    archive = folder / 'results' / RESULT
    command = ['pwsh', '-NoProfile', '-File', RECEIVER, '-KernelVersion', version,
               '-Assignment', folder / 'assignment.json', '-Destination', archive.parent,
               '-Python', sys.executable, '-PassesOnly']
    with ((folder / 'receive.stdout.log').open('ab') as stdout,
          (folder / 'receive.stderr.log').open('ab') as stderr):
        for attempt in range(3):
            result = subprocess.run(command, cwd=ROOT, stdout=stdout, stderr=stderr)
            if result.returncode == 0:
                break
            error = (folder / 'receive.stderr.log').read_text(encoding='utf-8', errors='replace')
            if 'Kaggle stopped with status' in error and re.search(
                    r'KernelWorkerStatus\.(ERROR|CANCELLED|CANCELED|FAILED)', error):
                return {'cloud job failed': 1}
            if attempt == 2:
                result.check_returncode()
            sleep(30)
    with ZipFile(archive) as bundle:
        progress = json.loads(bundle.read('progress.json'))
    return progress['status']


def loop(args):
    catalog = batch.storage.read(batch.LIBRARY / 'catalog.json')
    attempted = assignment(batch.WORK / 'cloud-assignment.json')
    attempted |= assignment(WORK / 'results-v2/assignment.json')
    folders = sorted((p for p in WORK.glob('continuation-*') if p.is_dir()),
                     key=lambda path: int(path.name.rsplit('-', 1)[-1]))
    for folder in folders:
        attempted |= assignment(folder / 'assignment.json')
    number = int(folders[-1].name.rsplit('-', 1)[-1]) if folders else 0
    update_ready_index(catalog)
    consecutive_failures = 0
    while True:
        unfinished = folders and not (folders[-1] / 'received.json').is_file()
        if unfinished:
            folder = folders[-1]
            version = kernel_version(folder) if (folder / 'push.log').exists() else (
                push(args.kaggle, folder, args.owner, args.date, number))
        else:
            remaining = [row['id'] for row in catalog['entries']
                         if row['video_status'] == 'Published' and row['youtube_id']
                         and row['id'] not in attempted and (
                             not (path := batch.WORK / 'receipts' / (row['id'] + '.json')).is_file()
                             or batch.storage.read(path).get('error') == batch.OLD_DISK_ERROR)]
            if not remaining:
                print('No new published recordings remain for Kaggle.', flush=True)
                return
            number += 1
            folder = WORK / f'continuation-{number:02d}'
            folders.append(folder)
            excluded = set(attempted)
            active = batch.WORK / 'spool'
            if active.is_dir():
                excluded.update(p.name.rsplit('-', 1)[0] for p in active.iterdir() if p.is_dir())
            size = min(30, len(set(remaining) - excluded))
            if not size:
                print('The remaining recordings are already in the local workers.', flush=True)
                return
            subprocess.run([sys.executable, '-X', 'utf8', PACKAGER, '--count', str(size),
                            '--output', folder / NOTEBOOK, '--assignment-output',
                            folder / 'assignment.json', '--exclude', *sorted(excluded)],
                           cwd=ROOT, check=True)
            attempted |= assignment(folder / 'assignment.json')
            version = push(args.kaggle, folder, args.owner, args.date, number)
        print(f'{folder.name}: {version} ({len(assignment(folder / "assignment.json"))} recordings)', flush=True)
        totals = receive(folder, version)
        update_ready_index(catalog)
        batch.save(folder / 'received.json', {'notebook': version, 'status': totals})
        print(f'{folder.name}: {totals}', flush=True)
        consecutive_failures = consecutive_failures + 1 if 'cloud job failed' in totals else 0
        if consecutive_failures >= 3:
            raise RuntimeError('Three consecutive Kaggle job failures; inspect the receive logs')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kaggle', required=True, type=Path)
    parser.add_argument('--owner', required=True)
    parser.add_argument('--date', required=True)
    args = parser.parse_args()
    batch.WORK = WORK
    with batch.exclusive_run():
        batch.WORK = ROOT / 'output/mfd-full'
        loop(args)


if __name__ == '__main__':
    main()
