"""Distribute only extension runtime files; never include local connection tokens."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import argparse
import json
import re

root = Path(__file__).resolve().parents[1]
source = root / "extension"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--bim-origin", help="Build the BIM pilot for one fixed Cloudflare origin.")
args = parser.parse_args()
if args.bim_origin and not re.fullmatch(r"https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev", args.bim_origin):
    parser.error("Provide the exact HTTPS workers.dev origin, with no path or trailing slash.")
name = "youtube-bim-cloud-extension.zip" if args.bim_origin else "youtube-sign-companion-extension.zip"
destination = root / "output" / name
destination.parent.mkdir(exist_ok=True)
files = [path for path in source.rglob("*") if path.is_file()
         and path.name not in ("connection.local.json", "demo.js", "phrases.js")
         and not any(part in ("demo", "phrases") for part in path.relative_to(source).parts) and not path.name.endswith(".test.mjs")
         and (path.suffix in (".js", ".json", ".html", ".css", ".glb") or path.name == "LICENSE")]
with ZipFile(destination, "w", ZIP_DEFLATED) as archive:
    for path in sorted(files):
        relative = path.relative_to(source).as_posix()
        if args.bim_origin and relative == "manifest.json":
            manifest = json.loads(path.read_bytes())
            manifest.update(
                name="YouTube BIM Companion",
                version="0.8.0",
                description="Play published Bahasa Isyarat Malaysia (BIM) motions beside YouTube captions.",
                permissions=["activeTab", "storage"],
                host_permissions=["https://www.youtube.com/*", args.bim_origin + "/*"],
            )
            manifest.pop("optional_host_permissions", None)
            archive.writestr(relative, json.dumps(manifest, ensure_ascii=False, indent=2))
        elif args.bim_origin and relative == "bim-origin.js":
            archive.writestr(relative, "globalThis.CompanionBimOrigin = " + json.dumps(args.bim_origin) + ";\n")
        else:
            archive.write(path, relative)
with ZipFile(destination) as archive:
    assert "manifest.json" in archive.namelist()
    manifest = json.loads(archive.read("manifest.json"))
    assert manifest["content_scripts"][-1]["js"] == ["captions.js", "bim-origin.js", "bim-library.js", "content.js"]
    if args.bim_origin:
        assert manifest["host_permissions"] == ["https://www.youtube.com/*", args.bim_origin + "/*"]
        assert "optional_host_permissions" not in manifest
    assert all("phrases" not in name and "/demo/" not in name and name != "demo.js" for name in archive.namelist())
    assert "avatar/vendor/LICENSE" in archive.namelist()
    assert all(name in archive.namelist() for name in ("avatar/assets/left.glb", "avatar/assets/right.glb", "avatar/assets/LICENSE"))
    assert all("connection.local" not in name and ".env" not in name for name in archive.namelist())
    # Check actual local credentials without printing them or putting them in the package.
    env_file = root / ".env.local"
    if env_file.exists():
        secrets = [line.split("=", 1)[1].strip().strip("\"'").encode()
                   for line in env_file.read_text(encoding="utf-8-sig").splitlines()
                   if line.startswith(("APP_TOKEN=", "SIGNSTREAM_PUBLISHABLE_KEY=", "SIGNSTREAM_SECRET_KEY="))]
        assert all(secret not in archive.read(name) for name in archive.namelist() for secret in secrets if len(secret) > 12), "Private configuration detected in package"
print(f"Packaged {len(files)} runtime files: {destination}")
