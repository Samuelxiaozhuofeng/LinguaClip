#!/bin/bash
# Builds whisper-cli and whisper-server that the app downloads on first use
# (Release asset "whisper-cli-1.8.4"). Static: they link only macOS system
# frameworks, so they run on a Mac with no Homebrew. After uploading a new build,
# put its sha256 and size into WHISPER_CLI in src-tauri/src/whisper_setup.rs.
# Intel build: ARCH=x86_64 scripts/build-whisper-cli.sh (CPU only; Release "whisper-cli-1.8.4-x86_64").
set -euo pipefail

VERSION=v1.8.4
WORK=src-tauri/target/whisper-cli-build
ARCH=${ARCH:-arm64}
BUILD=$WORK/build-$ARCH
OUT=src-tauri/target/whisper-cli-$ARCH
OUT_SERVER=src-tauri/target/whisper-server-$ARCH
EXTRA=(); [ "$ARCH" = x86_64 ] && EXTRA=(-DGGML_METAL=OFF -DGGML_NATIVE=OFF)

command -v cmake >/dev/null || { echo "需要 cmake：brew install cmake" >&2; exit 1; }
[ -d "$WORK" ] || git clone -q --depth 1 --branch "$VERSION" https://github.com/ggml-org/whisper.cpp "$WORK"
cmake -S "$WORK" -B "$BUILD" -DCMAKE_OSX_ARCHITECTURES="$ARCH" ${EXTRA[@]+"${EXTRA[@]}"} -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
  -DGGML_METAL_EMBED_LIBRARY=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=ON \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=13.0
cmake --build "$BUILD" -j --target whisper-cli whisper-server
cp "$BUILD/bin/whisper-cli" "$OUT"
cp "$BUILD/bin/whisper-server" "$OUT_SERVER"
chmod 0755 "$OUT" "$OUT_SERVER"
for bin in "$OUT" "$OUT_SERVER"; do
  otool -L "$bin"
  shasum -a 256 "$bin"
  stat -f "%z bytes" "$bin"
done
