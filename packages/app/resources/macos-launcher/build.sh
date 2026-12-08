#!/bin/bash
# Developer/CI recipe (not used by npm or by bundle provisioning).
set -euo pipefail
export LC_ALL=C
here=$(dirname -- "${BASH_SOURCE[0]}")
output=${1:?usage: build.sh OUTPUT_PATH}
if [[ $(/usr/bin/xcodebuild -version) != $'Xcode 27.2\nBuild version 27B52' ]]; then
  echo 'The launcher build requires Xcode 27.2 (27B52). Set DEVELOPER_DIR accordingly.' >&2
  exit 1
fi
sdk=$(/usr/bin/xcrun --sdk macosx27.2 --show-sdk-path)
clang=$(/usr/bin/xcrun --sdk macosx27.2 --find clang)
lipo=$(/usr/bin/xcrun --sdk macosx27.2 --find lipo)
tmp=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/mono-agent-launcher.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
for arch in arm64 x86_64; do
  "$clang" -arch "$arch" -isysroot "$sdk" -mmacosx-version-min=13.0 \
    -std=c17 -O2 -Wall -Wextra -Werror -fstack-protector-strong \
    -Wl,-no_adhoc_codesign -o "$tmp/$arch" "$here/launcher.c"
done
"$lipo" -create -output "$output" "$tmp/arm64" "$tmp/x86_64"
chmod 0755 "$output"
