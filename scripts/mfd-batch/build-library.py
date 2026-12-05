"""Populate the local MFD library from a frozen official catalog."""

import argparse
import csv
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import importlib
import io
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Lock
from time import perf_counter, sleep
from urllib.parse import unquote


SCRIPT = Path(__file__).resolve()
ROOT = SCRIPT.parents[2]
LIBRARY = ROOT / 'models/bim-library/mfd'
WORK = ROOT / 'output/mfd-full'
sys.path.insert(0, str(SCRIPT.parents[1]))
audit = importlib.import_module('check-mfd-local-batch')
convert = importlib.import_module('run-auto').convert
storage = audit.storage

AVAILABLE = {'previously approved', 'local pass'}
RETRYABLE = {'source unavailable', 'conversion error'}
MIN_FREE_BYTES = 1024**3
OLD_DISK_ERROR = 'Free disk space is below 1 GiB'


class DiskFull(RuntimeError):
    pass


def save(path, value):
    storage.atomic_write(path, (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
                                + '\n').encode('utf-8'))


def official_page(url):
    return unquote(url).casefold().rstrip('/')


def matches(old, row):
    return (old['youtube_id'] == row['youtube_id']
            and old['english'].strip().casefold() == row['english'].casefold()
            and old['malay'].strip().casefold() == row['malay'].casefold())


def old_sources():
    result = defaultdict(list)
    for path in sorted((ROOT / 'output').glob('mfd-*/.work/source/*/source.json')):
        row = storage.read(path)
        if (row.get('youtube_id') and row.get('frame_sequence_sha256')
                and all(field in row for field in ('id', 'english', 'malay', 'url', 'count'))
                and len(list(path.parent.glob('frame*.jpg'))) == row['count']):
            result[row['youtube_id']].append((path.parent, row))
    return result


def clip_for_entry(entry_path):
    entry = storage.read(entry_path)
    clip = (entry_path.parent / entry['clip']).resolve()
    if (clip.parent != (LIBRARY / 'clips').resolve() or not re.fullmatch(r'[0-9a-f]{64}', clip.stem)
            or storage.digest(clip.read_bytes()) != clip.stem):
        raise ValueError(f'Invalid library clip for {entry_path.name}')
    return clip


def approved_entry(row, known, previous_entries):
    for _, old in known:
        path = LIBRARY / 'entries' / (old['id'] + '.json')
        if path not in previous_entries:
            continue
        entry = previous_entries[path]
        if (entry['status'] in {'user_approved', 'ai_visual_pass'}
                and official_page(entry['source']) == official_page(old['url'])
                and entry['english'].strip().casefold() == row['english'].casefold()):
            return path
    return None


@contextmanager
def exclusive_run(wait=False):
    WORK.mkdir(parents=True, exist_ok=True)
    with (WORK / 'run.lock').open('a+b') as lock:
        if lock.tell() == 0:
            lock.write(b'\0')
            lock.flush()
        lock.seek(0)
        while True:
            try:
                if os.name == 'nt':
                    import msvcrt
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if not wait or error.errno not in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    raise
                sleep(5)
        yield


def record(row, state, **details):
    result = {**row, 'state': state, **details}
    save(WORK / 'receipts' / (row['id'] + '.json'), result)
    return result


def existing_receipt(row, rules):
    path = WORK / 'receipts' / (row['id'] + '.json')
    if not path.exists():
        return None
    result = storage.read(path)
    if any(result.get(key) != value for key, value in row.items()):
        raise ValueError(f'Catalog row changed for checkpoint {row["id"]}')
    if result['state'] == 'source unavailable' and result.get('error') == OLD_DISK_ERROR:
        return None
    if result['state'] in AVAILABLE:
        entry = (ROOT / result['entry']).resolve()
        if entry.parent != (LIBRARY / 'entries').resolve() or clip_for_entry(entry).stem != result['clip_sha256']:
            raise ValueError(f'Approved clip changed for checkpoint {row["id"]}')
    if result['state'] in {'local pass', 'hold'}:
        if result['rules_sha256'] != rules:
            raise ValueError(f'Audit rules changed for checkpoint {row["id"]}')
        evidence = ROOT / result['audit']
        if storage.digest(evidence.read_bytes()) != result['audit_sha256']:
            raise ValueError(f'Audit evidence changed for checkpoint {row["id"]}')
        candidate = ROOT / result['motion']
        if storage.digest(candidate.read_bytes()) != result['clip_sha256']:
            raise ValueError(f'Candidate changed for checkpoint {row["id"]}')
    return result


def prepare_cached(known, output, row):
    directory, old = known[0]
    output.mkdir()
    for index in range(old['count']):
        filename = f'frame{index:03}.jpg'
        source = directory / filename
        try:
            os.link(source, output / filename)
        except OSError:
            shutil.copyfile(source, output / filename)
    save(output / 'source.json', {**row, **old, 'id': row['id'], 'name': row['id']})


def request_capture(player, row, output):
    player.stdin.write(json.dumps(dict(row=row, directory=str(output))) + '\n')
    player.stdin.flush()
    reply = player.stdout.readline()
    if not reply:
        raise RuntimeError('Source player closed while capturing ' + row['id'])
    result = json.loads(reply)
    if result['id'] != row['id'] or not result['ready']:
        raise ValueError(result.get('error') or 'Source player returned the wrong recording')


def process(row, known, capture, rules, retry_depth, launch_browser):
    key = row['id']
    candidates = WORK / 'candidates'
    repairs = WORK / 'repairs'
    stage = 'source unavailable'
    started = perf_counter()
    try:
        if not known and (not row['youtube_id'] or not launch_browser):
            raise ValueError('No playable video link' if not row['youtube_id'] else 'Original not on disk')
        with TemporaryDirectory(prefix=key + '-', dir=WORK / 'spool') as temp:
            batch = Path(temp)
            sources = batch / '.work/source'
            sources.mkdir(parents=True)
            source = sources / key
            if known:
                prepare_cached(known, source, row)
            else:
                capture(row, source)
            sample = storage.read(source / 'source.json')
            if (sample['id'] != key or sample['youtube_id'] != row['youtube_id']
                    or sample['fps'] != 20 or not 2 <= sample['count'] <= 301):
                raise ValueError('Captured source does not match the catalog')
            stage = 'conversion error'
            conversion_started = perf_counter()
            converted = convert(sample, batch=batch, dest=candidates, repo=ROOT, recipe=ROOT,
                                log_dir=WORK / 'logs', resume=False)
            audit_started = perf_counter()
            result = audit.audit_with_depth_retry(sample, sources, candidates, (), None, repairs, retry_depth)
            timing = dict(source=round(conversion_started - started, 2),
                          conversion=round(audit_started - conversion_started, 2),
                          audit=round(perf_counter() - audit_started, 2))
            if (result['verdict'] not in {'locally eligible', 'hold'} or not result['tracked_from_original']
                    or result['source_sha256'] != converted['source_frame_sequence_sha256']):
                raise ValueError('Local audit did not independently check the locked source')
            if audit.rule_digest() != rules:
                raise RuntimeError('Audit rules changed during verification')
            motion = (repairs if 'face_repair' in result else candidates) / (key + '.json')
            data = motion.read_bytes()
            digest = storage.digest(data)
            if digest != result['motion_sha256']:
                raise ValueError('Audit hash does not match final clip')
            clip = json.loads(data)
            if (clip.get('format') != 'landmarks-v1' or clip['fps'] != sample['fps']
                    or len(clip['frames']) != sample['count'] or clip['source'] != sample['url']):
                raise ValueError('Final clip does not match its recording')
            evidence = WORK / 'audit' / (key + '.json')
            save(evidence, {'rules_sha256': rules, 'source': sample, 'review': result})
            details = dict(motion=motion.relative_to(ROOT).as_posix(), clip_sha256=digest,
                           audit=evidence.relative_to(ROOT).as_posix(), audit_sha256=storage.digest(evidence.read_bytes()),
                           source_sha256=result['source_sha256'], source_frame_count=sample['count'],
                           rules_sha256=rules, gates=result['gates'])
            if result['verdict'] == 'hold':
                return record(row, 'hold', timing_seconds=timing, **details)
            if result['gates']:
                raise ValueError('Passing audit still has outstanding findings')
            clip_path = LIBRARY / 'clips' / (digest + '.json')
            entry_path = LIBRARY / 'entries' / (key + '.json')
            entry = dict(id=key, malay=row['malay'], english=row['english'], source=sample['url'],
                         source_id=row['source_id'], source_video=row['video_url'],
                         clip='../clips/' + clip_path.name, status='local_source_pass', review=details)
            if entry_path.exists() and storage.read(entry_path) != entry:
                raise ValueError('An existing library entry has a different version')
            if not clip_path.exists():
                storage.atomic_write(clip_path, data)
            if storage.digest(clip_path.read_bytes()) != digest:
                raise ValueError('Content-addressed clip is inconsistent')
            if not entry_path.exists():
                save(entry_path, entry)
            return record(row, 'local pass', entry=entry_path.relative_to(ROOT).as_posix(),
                          timing_seconds=timing, **details)
    except (OSError, KeyError, ValueError, RuntimeError, AssertionError, subprocess.SubprocessError) as error:
        if (getattr(error, 'errno', None) == errno.ENOSPC or getattr(error, 'winerror', None) in {39, 112}
                or shutil.disk_usage(WORK).free < MIN_FREE_BYTES
                or 'ENOSPC' in str(error) or 'no space left on device' in str(error).casefold()):
            raise DiskFull(OLD_DISK_ERROR) from error
        details = {'error': str(error)[:900]}
        if stage == 'conversion error':
            log = WORK / 'logs' / (key + '-conversion.log')
            if log.exists():
                details['log'] = log.relative_to(ROOT).as_posix()
                if isinstance(error, subprocess.CalledProcessError):
                    lines = log.read_text(encoding='utf-8', errors='replace').splitlines()
                    if lines and 'unreviewed_preview' not in lines[-1]:
                        details['error'] = lines[-1][:900]
        return record(row, stage, **details)


def report_unavailable(rows, results, path):
    output = io.StringIO(newline='')
    fields = ('id', 'english', 'malay', 'state', 'reason', 'source_page', 'evidence')
    writer = csv.DictWriter(output, fieldnames=fields)
    writer.writeheader()
    for source in rows:
        row = results[source['id']]
        if row['state'] not in AVAILABLE:
            writer.writerow(dict(id=row['id'], english=row['english'], malay=row['malay'], state=row['state'],
                                 reason='; '.join(row.get('gates', ())) or row.get('error', ''),
                                 source_page=row['url'], evidence=row.get('audit') or row.get('log', '')))
    storage.atomic_write(path, output.getvalue().encode('utf-8-sig'))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--fetch-missing', action='store_true', help='Read missing originals through the official player.')
    cli.add_argument('--ids', nargs='+', help='Run only the listed official IDs.')
    cli.add_argument('--cloud-assignment', type=Path, help='Leave these frozen catalog IDs to a separate cloud batch.')
    cli.add_argument('--workers', type=int, choices=range(1, 5), default=2)
    cli.add_argument('--wait-for-lock', action='store_true')
    cli.add_argument('--retry-errors', action='store_true')
    cli.add_argument('--retry-depth', action='store_true')
    args = cli.parse_args()
    catalog = storage.read(LIBRARY / 'catalog.json')
    rows = catalog['entries']
    if (catalog['entry_count'] != len(rows) or len({r['id'] for r in rows}) != len(rows)
            or any(not re.fullmatch(r'mfd-[0-9]+', row['id']) for row in rows)):
        cli.error('Incomplete or inconsistent catalog')
    serialized = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if storage.digest(serialized) != catalog['entries_sha256']:
        cli.error('Official catalog changed')
    keys = set(args.ids or [row['id'] for row in rows])
    by_id = {row['id']: row for row in rows}
    if keys - by_id.keys():
        cli.error('Unknown official catalog ID')
    reserved = set()
    if args.cloud_assignment:
        assignment = storage.read(args.cloud_assignment)
        reserved = set(assignment['ids'])
        if (assignment['catalog_sha256'] != catalog['entries_sha256'] or not reserved
                or len(reserved) != len(assignment['ids']) or reserved - keys):
            cli.error('Cloud assignment differs from the catalog or requested cohort')
    rules = audit.rule_digest()

    with exclusive_run(args.wait_for_lock):
        for name in ('candidates', 'repairs', 'logs', 'spool'):
            (WORK / name).mkdir(exist_ok=True)
        cached = old_sources()
        old_entries = {path: storage.read(path) for path in (LIBRARY / 'entries').glob('*.json')
                       if not re.fullmatch(r'mfd-[0-9]+', path.stem)}
        results = {}
        tasks = []
        for row in rows:
            key = row['id']
            previous = existing_receipt(row, rules)
            retry = previous and key not in reserved and args.retry_errors and previous['state'] in RETRYABLE
            if previous and (key not in keys or not retry):
                results[key] = previous
            if key not in keys or key in reserved or (previous and not retry):
                continue
            known = [(directory, old) for directory, old in cached[row['youtube_id']] if matches(old, row)]
            entry = approved_entry(row, known, old_entries)
            if entry is not None:
                clip = clip_for_entry(entry)
                results[key] = record(row, 'previously approved', entry=entry.relative_to(ROOT).as_posix(),
                                      clip_sha256=clip.stem)
            else:
                tasks.append((row, known))

        state_lock = Lock()
        capture_lock = Lock()
        browser = None
        timings = []
        queue = Queue()
        # Start with local originals and a few new captures, then drain the entire queue.
        local = [task for task in tasks if task[1]]
        new = [task for task in tasks if not task[1]]
        initial = [item for pair in zip(local[:4], new[:4]) for item in pair]
        scheduled = {item[0]['id'] for item in initial}
        for row, known in initial + [item for item in tasks if item[0]['id'] not in scheduled]:
            queue.put((row, known, 1))

        paused_for_disk = False

        def summary(running):
            for key in reserved - results.keys():
                result = existing_receipt(by_id[key], rules)
                if result:
                    results[key] = result
            counts = Counter(item['state'] for item in results.values())
            counts['pending'] = len(rows) - len(results)
            available = {key: {'entry': item['entry'], 'clip_sha256': item['clip_sha256']}
                         for key, item in results.items() if item['state'] in AVAILABLE}
            completed = counts['pending'] == 0 and not running
            if completed:
                report_unavailable(rows, results, WORK / 'not-admitted.csv')
            save(WORK / 'progress.json', dict(catalog_entries=len(rows), status=counts,
                 available=len(available), paid_model_calls=0, running=running,
                 assigned_to_kaggle=len(reserved - results.keys()),
                 paused_for_disk=paused_for_disk, completed=completed, workers=args.workers,
                 timed_clips=len(timings), stage_median_seconds={
                     stage: round(median(row[stage] for row in timings[-30:]), 2)
                     for stage in ('source', 'conversion', 'audit')
                 } if timings else {},
                 updated_at=datetime.now(timezone.utc).isoformat()))
            save(LIBRARY / 'catalog-ready.json', dict(catalog_sha256=catalog['entries_sha256'], entries=available))

        def wait_for_space():
            nonlocal paused_for_disk
            while True:
                with state_lock:
                    low = shutil.disk_usage(WORK).free < MIN_FREE_BYTES
                    if low != paused_for_disk:
                        paused_for_disk = low
                        summary(True)
                        print('Paused for free disk space' if low else 'Free disk space recovered; continuing', flush=True)
                    if not low:
                        return
                sleep(30)

        def capture(row, destination):
            nonlocal browser
            with capture_lock:
                if browser is None or browser.poll() is not None:
                    browser = subprocess.Popen(['node', SCRIPT.with_name('capture.cjs'), '--worker'],
                                               cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                               text=True, encoding='utf-8')
                request_capture(browser, row, destination)

        def work():
            while True:
                try:
                    row, known, attempt = queue.get_nowait()
                except Empty:
                    return
                while True:
                    wait_for_space()
                    try:
                        outcome = process(row, known, capture, rules, args.retry_depth, args.fetch_missing)
                        break
                    except DiskFull:
                        print(row['id'], 'queued again after a disk-space interruption', flush=True)
                        sleep(30)
                if outcome['state'] == 'source unavailable' and attempt == 1 and args.fetch_missing:
                    queue.put((row, known, attempt + 1))
                    print(row['id'], 'source access will be retried:', outcome['error'], flush=True)
                    continue
                with state_lock:
                    results[row['id']] = outcome
                    if 'timing_seconds' in outcome:
                        timings.append(outcome['timing_seconds'])
                    summary(True)
                    print(row['id'], outcome['state'], outcome.get('gates', outcome.get('error', '')),
                          outcome.get('timing_seconds', ''), flush=True)

        print(f'{len(rows)} catalog entries, {len(results)} recorded, {queue.qsize()} queued', flush=True)
        summary(True)
        try:
            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                for future in as_completed([pool.submit(work) for _ in range(args.workers)]):
                    future.result()
        finally:
            try:
                if browser is not None:
                    browser.stdin.close()
                    browser.wait(timeout=30)
                    browser.stdout.close()
            finally:
                summary(False)


if __name__ == '__main__':
    main()
