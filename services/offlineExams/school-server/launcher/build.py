#!/usr/bin/env python3
"""Build the generic Doravo Windows x64 template. School admins never run this."""
import argparse
import gzip
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / "launcher"
ASSETS = LAUNCHER / "assets"
VERSION = "v24.24.0"
NODE_SHA = "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e"
NODE_URL = f"https://nodejs.org/dist/{VERSION}/win-x64/node.exe"
LICENSE_URL = f"https://raw.githubusercontent.com/nodejs/node/{VERSION}/LICENSE"


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1024 * 1024), b""):
            h.update(b)
    return h.hexdigest()


def fetch(url, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size:
        return
    request = urllib.request.Request(url, headers={"User-Agent": "Doravo-Windows-Template-Build/1.0"})
    with urllib.request.urlopen(request, timeout=120) as response, open(path, "wb") as out:
        shutil.copyfileobj(response, out)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", default=str(Path.home() / ".cache" / "doravo-windows-build"))
    parser.add_argument("--skip-tests", action="store_true")
    args = parser.parse_args()
    cache = Path(args.cache)
    ASSETS.mkdir(parents=True, exist_ok=True)
    node = cache / "node.exe"
    fetch(NODE_URL, node)
    if sha(node) != NODE_SHA:
        node.unlink(missing_ok=True)
        raise SystemExit("Node.exe checksum mismatch; the file was removed. Retry the build.")
    with open(node, "rb") as src, open(ASSETS / "node.exe.gz", "wb") as dst:
        with gzip.GzipFile(filename="", mode="wb", compresslevel=9, mtime=0, fileobj=dst) as gz:
            shutil.copyfileobj(src, gz)
    (ASSETS / "node.sha256").write_text(NODE_SHA + "\n")
    fetch(LICENSE_URL, ROOT / "LICENSE-NODE.txt")
    files = [ROOT / n for n in ["package.json", "server.js", "store.js", "model.js", "contract.js", "sync.js", "seb-file.js", "kiosk-proof.js", "x509.js", "license.js", "public-key.txt", "LICENSE-NODE.txt"]]
    files += sorted(p for p in (ROOT / "public").rglob("*") if p.is_file())
    with zipfile.ZipFile(ASSETS / "payload.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p in files:
            rel = p.relative_to(ROOT).as_posix()
            info = zipfile.ZipInfo(rel, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            z.writestr(info, p.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    shutil.copy2(ROOT / "public-key.txt", LAUNCHER / "public-key.txt")
    if not args.skip_tests:
        subprocess.run(["go", "test", "./..."], cwd=LAUNCHER, check=True)
    out = ROOT / "windows" / "Doravo-School-Server-template.exe"
    out.parent.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "GOOS": "windows", "GOARCH": "amd64", "CGO_ENABLED": "0"}
    subprocess.run(["go", "build", "-buildvcs=false", "-trimpath", "-ldflags=-s -w", "-o", str(out), "."], cwd=LAUNCHER, env=env, check=True)
    print(out)
    print("SHA256", sha(out))


if __name__ == "__main__":
    main()
