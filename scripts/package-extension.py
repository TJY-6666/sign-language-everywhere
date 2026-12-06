"""Distribute only extension runtime files; never include local connection tokens."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import argparse
import json
import re

root = Path(__file__).resolve().parents[1]
source = root / "extension"
parser = argparse.ArgumentParser(description=__doc__)
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--bim-origin", help="Build the BIM demo for one fixed Cloudflare origin.")
mode.add_argument("--reviewed-pilot-origin", help="Build an approved-only BIM extension for a deployed pilot origin.")
mode.add_argument("--local-demo", action="store_true", help="Build for the local BIM library preview on port 4340.")
parser.add_argument("--hosted-sentences", action="store_true", help="Use the BIM HTTPS origin for sentence processing.")
parser.add_argument("--output", type=Path, help="Write the ZIP to this file.")
args = parser.parse_args()
if args.hosted_sentences and not args.bim_origin:
    parser.error("Hosted sentences require --bim-origin.")
if args.bim_origin and not re.fullmatch(r"https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev", args.bim_origin):
    parser.error("Provide the exact HTTPS workers.dev origin, with no path or trailing slash.")
if args.reviewed_pilot_origin and not re.fullmatch(r"https://(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+", args.reviewed_pilot_origin):
    parser.error("Provide the exact public HTTPS pilot origin, with no path or trailing slash.")
origin = "http://127.0.0.1:4340" if args.local_demo else args.reviewed_pilot_origin or args.bim_origin
custom_sentence_origin = args.hosted_sentences or args.local_demo
meet = root / "pilots" / "meet"
meet_manifest = json.loads((meet / "manifest.json").read_bytes()) if args.bim_origin or args.local_demo else None
if meet_manifest:
    meet_manifest["web_accessible_resources"][0]["resources"].append("bim-live-caption.js")
    if custom_sentence_origin:
        meet_manifest["content_scripts"][0]["js"].insert(0, "bim-origin.js")
name = ("bim-local-demo-extension.zip" if args.local_demo else "bim-reviewed-lookup-extension.zip" if args.reviewed_pilot_origin else
        "youtube-bim-cloud-extension.zip" if origin else "youtube-sign-companion-extension.zip")
destination = args.output or root / "output" / name
destination.parent.mkdir(exist_ok=True)
files = [path for path in source.rglob("*") if path.is_file()
         and path.name not in ("connection.local.json", "demo.js", "phrases.js")
         and not any(part in ("demo", "phrases") for part in path.relative_to(source).parts) and not path.name.endswith(".test.mjs")
         and (path.suffix in (".js", ".json", ".html", ".css", ".glb") or path.name == "LICENSE")]
with ZipFile(destination, "w", ZIP_DEFLATED) as archive:
    for path in sorted(files):
        relative = path.relative_to(source).as_posix()
        if origin and relative == "manifest.json":
            manifest = json.loads(path.read_bytes())
            manifest.update(
                name="BIM Sign Lookup (Local Demo)" if args.local_demo else "BIM Sign Lookup",
                version="0.13.0" if args.local_demo else "0.12.0" if args.hosted_sentences else "0.11.1" if meet_manifest else "0.10.1",
                description="Look up Bahasa Isyarat Malaysia (BIM) signs in selected web text and captions.",
                permissions=["activeTab", "storage", "contextMenus", "scripting"],
                host_permissions=["https://www.youtube.com/*", origin + "/*"],
            )
            manifest.pop("optional_host_permissions", None)
            manifest["web_accessible_resources"].append({
                "resources": ["reading-lookup.html"], "matches": ["http://*/*", "https://*/*"],
            })
            manifest["web_accessible_resources"][0]["resources"].extend(["bim-caption.js", "bim-terms.js"])
            if meet_manifest:
                if not custom_sentence_origin:
                    manifest["host_permissions"].append("http://127.0.0.1:4328/*")
                manifest["web_accessible_resources"][0]["resources"].extend(["bim-sentence.js", "bim-player.js", "bim-live-caption.js"])
                manifest["content_scripts"].extend(meet_manifest["content_scripts"])
                manifest["web_accessible_resources"].extend(meet_manifest["web_accessible_resources"])
            archive.writestr(relative, json.dumps(manifest, ensure_ascii=False, indent=2))
        elif origin and relative == "bim-origin.js":
            config = "globalThis.CompanionBimOrigin = " + json.dumps(origin) + ";\n"
            if args.reviewed_pilot_origin:
                config += "globalThis.CompanionBimPilotOrigin = " + json.dumps(origin) + ";\n"
            if meet_manifest:
                config += "globalThis.CompanionBimLiveCaptions = true;\n"
            if custom_sentence_origin:
                config += "globalThis.CompanionBimSentenceOrigin = globalThis.CompanionBimOrigin;\n"
            if args.local_demo:
                config += "globalThis.CompanionBimOffline = true;\n"
            archive.writestr(relative, config)
        else:
            archive.write(path, relative)
    if origin:
        public = root / "public"
        for name in ("bim-caption.js", "bim-lookup.css", "bim-lookup.js", "bim-player.js", "bim-sentence.js", "bim-terms.js"):
            archive.write(public / name, name)
        lookup = (public / "bim-lookup.html").read_text(encoding="utf-8")
        lookup = lookup.replace('<html lang="en">', '<html lang="en" data-reading-overlay>')
        lookup = lookup.replace('href="/bim-lookup.css"', 'href="bim-lookup.css"')
        lookup = lookup.replace('<script type="module" src="/bim-lookup.js">', '<script src="bim-origin.js"></script>\n  <script type="module" src="bim-lookup.js">')
        archive.writestr("reading-lookup.html", lookup)
        if meet_manifest:
            archive.write(public / "bim-live-caption.js", "bim-live-caption.js")
            archive.write(meet / "meet.js", "meet.js")
            assets = root / "assets" / "bim"
            for file in sorted(assets.rglob("*.json")):
                archive.write(file, "library/" + file.relative_to(assets).as_posix())
with ZipFile(destination) as archive:
    assert "manifest.json" in archive.namelist()
    manifest = json.loads(archive.read("manifest.json"))
    assert ["captions.js", "bim-origin.js", "bim-library.js", "content.js"] in [script["js"] for script in manifest["content_scripts"]]
    if origin:
        assert manifest["host_permissions"] == ["https://www.youtube.com/*", origin + "/*"] + (["http://127.0.0.1:4328/*"] if meet_manifest and not custom_sentence_origin else [])
        assert "optional_host_permissions" not in manifest
        assert "reading-lookup.html" in archive.namelist()
    if meet_manifest:
        assert "meet.js" in archive.namelist() and "library/index.json" in archive.namelist()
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
