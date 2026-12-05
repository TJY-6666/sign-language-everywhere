"""Render an MFD release rerun with the exact prior motion as a comparison."""
import os
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont, ImageOps
import imageio_ffmpeg


ROOT = Path(__file__).resolve().parent.parent


def replay(before, output, sources, preview_server, read, write, digest, *, examples=None):
    report = read(output/'result.json')
    records = {row['id']: row for row in read(output/'local-review.json')}
    changed = report['corrected']
    if not changed:
        return

    def link_frames(slug, work):
        dest = work/'source'/slug
        dest.mkdir(parents=True, exist_ok=True)
        for file in (sources/'.work/source'/slug).iterdir():
            if file.is_file() and not (dest/file.name).exists():
                os.link(file, dest/file.name)

    def capture_in(batch, slug):
        return batch/'.work/avatar'/slug/'capture.json'

    old_archives = [before, before.parent/'mfd-local-96', sources]
    previous, missing = {}, []
    fallback = output/'.work/prior-replay'
    for slug in changed:
        link_frames(slug, output/'.work')
        for archive in old_archives:
            stamp = capture_in(archive, slug)
            count = records[slug]['frames']
            if (stamp.exists() and read(stamp)['sha256'] == records[slug]['before_sha256']
                    and all((stamp.parent/f'{i:03}.jpg').exists() for i in range(count))):
                previous[slug] = stamp.parent
                break
        else:
            link_frames(slug, fallback/'.work')
            old_clip = fallback/'candidates'/f'{slug}.json'
            old_clip.parent.mkdir(parents=True, exist_ok=True)
            if not old_clip.exists():
                os.link(before/'candidates'/old_clip.name, old_clip)
            previous[slug] = capture_in(fallback, slug).parent
            missing.append(slug)

    renderer = ROOT/'scripts/mfd-batch/fast-render.mjs'
    with preview_server():
        if missing:
            subprocess.run(['node', renderer, fallback, *missing], cwd=ROOT, check=True)
        subprocess.run(['node', renderer, output, *changed], cwd=ROOT, check=True)

    for slug in changed:
        row = records[slug]
        new = read(capture_in(output, slug))
        old = read(previous[slug]/'capture.json')
        assert old['sha256'] == row['before_sha256'] and new['sha256'] == row['after_sha256']
        assert digest((output/'candidates'/f'{slug}.json').read_bytes()) == new['sha256']
        assert old['source_sha256'] == new['source_sha256'] == row['source_sha256']
        assert old['frames'] == new['frames'] == row['frames'] and old['fps'] == new['fps'] == 20
        row['replayed_frames'] = new['frames']

    def improvement(slug):
        return max((r['before'] - r['after'] for r in records[slug]['release_repairs']), default=0.)

    if examples is None:
        examples = sorted(changed, key=improvement, reverse=True)[:3]
    font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 20)
    small = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 17)
    sheet = Image.new('RGB', (826, 310*len(examples)), '#202729')
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    video = output/'before-after-examples.mp4'
    pending = output/'.before-after-examples.mp4'
    command = [ffmpeg, '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '1050x394',
               '-framerate', '20', '-i', 'pipe:0', '-an', '-c:v', 'libx264', '-threads', '2',
               '-pix_fmt', 'yuv420p', '-crf', '20', '-movflags', '+faststart', str(pending)]
    elapsed, timing = 0, []
    with subprocess.Popen(command, stdin=subprocess.PIPE) as process:
        for slug in examples:
            row = records[slug]
            strongest = max(row['release_repairs'], key=lambda edit: edit['before']-edit['after'], default=None)
            interval = strongest['source_release'] if strongest else row['mouth_repairs'][0]
            focus = sum(interval)//2
            timing.append(dict(id=slug, start=elapsed/20, end=(elapsed+row['frames'])/20, focus=focus/20))
            for i in range(row['frames']):
                tile = Image.new('RGB', (1050,394), '#202729')
                draw = ImageDraw.Draw(tile)
                draw.text((12,7), f"{row['name']}    {i/20:.2f} 秒", fill='white', font=font)
                files = [sources/'.work/source'/slug/f'frame{i:03}.jpg', previous[slug]/f'{i:03}.jpg',
                         capture_in(output, slug).parent/f'{i:03}.jpg']
                for j, (label, file) in enumerate(zip(('MFD 原片', '修前', '修后'), files)):
                    draw.text((12+j*350,36), label, fill='white', font=small)
                    with Image.open(file) as image:
                        w, h = image.size
                        crop = (int(.17*w), 0, int(.87*w), h) if j == 0 else (47, 24, 337, 375)
                        panel = ImageOps.contain(image.crop(crop).convert('RGB'), (342,334))
                    tile.paste(panel, (j*350+(350-panel.width)//2,59))
                if i == focus:
                    sheet.paste(tile.resize((826,310), Image.Resampling.LANCZOS), (0, 310*(len(timing)-1)))
                process.stdin.write(tile.tobytes())
            elapsed += row['frames']
        process.stdin.close()
        if process.wait():
            raise RuntimeError('MFD comparison encoding failed')
    proof = subprocess.check_output([ffmpeg, '-v','error','-i',str(pending),'-f','framemd5','-'], text=True)
    assert '#tb 0: 1/20' in proof
    assert [int(line.split(',')[2]) for line in proof.splitlines() if not line.startswith('#')] == list(range(elapsed))
    pending.replace(video)
    sheet.save(output/'examples.jpg', quality=93)
    write(output/'examples-timing.json', timing)
    write(output/'local-review.json', list(records.values()))
    write(output/'result.json', {**report, 'replayed': changed, 'example_frames': elapsed,
                                 'example_video_sha256': digest(video.read_bytes())})
    # The videos and capture manifests are the durable output. Individual JPEGs can be rendered again.
    for slug in changed:
        for index in range(records[slug]['frames']):
            (capture_in(output, slug).parent/f'{index:03}.jpg').unlink(missing_ok=True)
