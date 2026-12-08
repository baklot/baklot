#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
repo="${GITHUB_REPOSITORY:?}"
id="${1:?missing artifact ID}"
expected="${2:?missing artifact digest}"
destination="${3:?missing artifact destination}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail 'Invalid repository'
[[ "$id" =~ ^[1-9][0-9]*$ && "$expected" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Invalid artifact identity'
[ ! -e "$destination" ] && [ ! -L "$destination" ] || fail 'Artifact destination already exists'
tmp="$(mktemp -d "${RUNNER_TEMP:?}/baklot-artifact.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
gh api "repos/$repo/actions/artifacts/$id/zip" > "$tmp/archive.zip" || fail 'Artifact archive download failed'
hash="$(shasum -a 256 "$tmp/archive.zip" | awk '{print $1}')"
[ "sha256:$hash" = "$expected" ] || fail 'Artifact archive digest mismatch'
python3 - "$tmp/archive.zip" "$tmp/unpacked" <<'PY'
import os
import stat
import sys
import zipfile

archive, destination = sys.argv[1:]
with zipfile.ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if not entries or not any(not item.is_dir() for item in entries):
        raise ValueError("artifact archive is empty")
    seen = set()
    for item in entries:
        name = item.filename
        components = name.rstrip("/").split("/")
        mode = item.external_attr >> 16
        if (name != item.orig_filename or name.startswith("/") or "\\" in name or
            any(part in ("", ".", "..") for part in components) or
            stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR) or name.rstrip("/") in seen):
            raise ValueError("unsafe artifact archive member")
        seen.add(name.rstrip("/"))
    os.mkdir(destination)
    bundle.extractall(destination)
PY
mkdir -p "$(dirname "$destination")"
mv "$tmp/unpacked" "$destination"
