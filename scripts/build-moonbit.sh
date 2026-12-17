#!/bin/sh
# 构建 MoonBit SHA-1 wasm32 模块 → public/wasm/sha1.wasm
set -e
cd "$(dirname "$0")/.."
MOON_BIN="${MOON_BIN:-$HOME/.moon/bin}"
if [ ! -x "$MOON_BIN/moon" ]; then
  echo "未找到 moon 工具链（$MOON_BIN/moon），可通过 MOON_BIN 指定目录" >&2
  exit 1
fi
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release .)
cp moonbit/_build/wasm/release/build/sha1.wasm public/wasm/sha1.wasm
echo "build ok: public/wasm/sha1.wasm ($(wc -c < public/wasm/sha1.wasm) bytes)"
