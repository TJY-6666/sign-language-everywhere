"""Build the Meet lookup pilot with the shared BIM code and bundled demo assets."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
destination = root / "output" / "meet-bim-lookup.zip"
destination.parent.mkdir(exist_ok=True)
public = root / "public"
extension = root / "extension"
pilot = root / "pilots" / "meet"
assets = root / "assets" / "bim"

with ZipFile(destination, "w", ZIP_DEFLATED) as archive:
    for name in ("manifest.json", "meet.js"):
        archive.write(pilot / name, name)
    archive.write(extension / "bim-library.js", "bim-library.js")
    for name in ("bim-caption.js", "bim-player.js", "bim-sentence.js", "bim-terms.js"):
        archive.write(public / name, name)
    for file in sorted((extension / "avatar").rglob("*")):
        relative = file.relative_to(extension)
        if file.is_file() and not {"demo", "phrases"}.intersection(relative.parts) and not file.name.endswith(".test.mjs"):
            archive.write(file, relative.as_posix())
    for file in sorted(assets.rglob("*.json")):
        archive.write(file, "library/" + file.relative_to(assets).as_posix())

with ZipFile(destination) as archive:
    assert all(".env" not in name and "connection.local" not in name for name in archive.namelist())
    assert "avatar/bim.html" in archive.namelist()
    assert "library/index.json" in archive.namelist()
print(f"Packaged Meet BIM lookup: {destination}")
