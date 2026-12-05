from hashlib import sha256
from pathlib import Path
import json
import subprocess
import sys

import imageio_ffmpeg
from PIL import Image, ImageDraw, ImageFont, ImageOps

work = Path(__file__).resolve().parent
out = work.parent
clips = json.loads((out / "sample-lock.json").read_text(encoding="utf-8-sig"))["selected_without_viewing"]
labels = {clip["id"]: f'{clip["malay"]} / {clip["english"]}' for clip in clips}
sources = {name: json.loads((work / "source" / name / "source.json").read_text(encoding="utf-8-sig")) for name in labels}
counts = {name: data["count"] for name, data in sources.items()}
fps = 20
size = (1440, 624)
bg = "#182126"
ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
small, label, title = (ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", size) for size in (18, 23, 29))


def panel(name, index, source, crop=False):
    file = (work / "source" / name / f"frame{index:03}.jpg" if source
            else work / "avatar" / name / f"{index:03}.png")
    with Image.open(file) as image:
        # Keep both full views in the video, trimming only a blank bar above the avatar.
        x = int(image.width * (0.10 if source else 0.08)) if crop else 0
        top = 0 if source else round(image.height * 0.10)
        return image.convert("RGB").crop((x, top, image.width - x, image.height))


def compose(name, index):
    tile = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(tile)
    draw.text((18, 12), labels[name], font=title, fill="white")
    draw.text((1420, 16), f"{index / fps:.2f} s  |  {index + 1:02}/{counts[name]:02} 帧",
              font=label, anchor="ra", fill="#c5d8d2")
    width = (tile.width - 36) // 2
    for j, side in enumerate((True, False)):
        x = 18 + j * width
        draw.text((x, 63), "MFD 原片" if side else "角色回放 · 3D 角色", font=label, fill="white")
        draw.rectangle((x, 100, x + width - 12, 602), fill="#101a22" if side else "#303636")
        image = ImageOps.contain(panel(name, index, side), (width - 12, 503), Image.Resampling.LANCZOS)
        tile.paste(image, (x + (width - 12 - image.width) // 2, 100 + (503 - image.height) // 2))
    return tile


def encode(file, names):
    pending = file.with_name("." + file.name)
    command = [ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
               "-s", f"{size[0]}x{size[1]}", "-framerate", str(fps), "-i", "pipe:0",
               "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "17",
               "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(pending)]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as process:
        for name in names:
            for i in range(counts[name]):
                process.stdin.write(compose(name, i).tobytes())
        process.stdin.close()
        assert process.wait() == 0
    result = subprocess.run(
        [ffmpeg, "-v", "error", "-i", str(pending), "-f", "framemd5", "-"],
        capture_output=True, text=True, check=True,
    ).stdout
    rows = [line.split(",") for line in result.splitlines() if line and not line.startswith("#")]
    assert f"#tb 0: 1/{fps}" in result
    assert [int(row[2]) for row in rows] == list(range(sum(counts[name] for name in names)))
    pending.replace(file)
    print(file.name, len(rows), "verified frames", flush=True)


def sheets():
    dest = work / "sheets"
    dest.mkdir(exist_ok=True)
    for name, count in counts.items():
        for start in range(0, count, 12):
            tile = Image.new("RGB", (1440, 984), bg)
            draw = ImageDraw.Draw(tile)
            draw.text((14, 6), labels[name] + "  |  MFD 原片 / 角色回放 · 3D 角色", font=label, fill="white")
            for i in range(start, min(start + 12, count)):
                j = i - start
                x, y = j % 3 * 480, j // 3 * 232 + 42
                draw.text((x + 8, y), f"{i / fps:.2f}s  #{i:02}", font=small, fill="white")
                for k, side in enumerate((True, False)):
                    shot = ImageOps.contain(panel(name, i, side, True), (232, 202), Image.Resampling.LANCZOS)
                    tile.paste(shot, (x + 5 + k * 234 + (234 - shot.width) // 2, y + 25 + (202 - shot.height) // 2))
            tile.save(dest / f"{name}-{start:03}.png")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        # Keys are chosen from the visual review: e.g. compose.py honey:16.
        examples = out / "examples"
        examples.mkdir(exist_ok=True)
        for key in sys.argv[1:]:
            name, value = key.split(":")
            index = int(value)
            assert 0 <= index < counts[name]
            compose(name, index).save(examples / f"{name}-{index / fps:.2f}.png")
    else:
        capture = json.loads((work / "capture.json").read_text(encoding="utf-8"))
        assert [(item["id"], item["frames"]) for item in capture] == list(counts.items())
        for item in capture:
            data = (out / "candidates" / f'{item["id"]}.json').read_bytes()
            assert sha256(data).hexdigest() == item["sha256"] and item["fps"] == fps
        sheets()
        for name in labels:
            encode(out / "candidates" / f"{name}-comparison.mp4", [name])
        encode(out / "final-comparison.mp4", list(labels))
