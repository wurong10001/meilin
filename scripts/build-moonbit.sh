#!/bin/sh
# 构建 MoonBit wasm32 模块 → public/wasm/sha1.wasm + public/wasm/search.wasm
set -e
cd "$(dirname "$0")/.."
MOON_BIN="${MOON_BIN:-$HOME/.moon/bin}"
if [ ! -x "$MOON_BIN/moon" ]; then
  echo "未找到 moon 工具链（$MOON_BIN/moon），可通过 MOON_BIN 指定目录" >&2
  exit 1
fi
# SHA-1 工作台模块（根包）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release .)
# Web Search 核心模块（search 子包）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release ./search)
mkdir -p public/wasm
cp moonbit/_build/wasm/release/build/sha1.wasm public/wasm/sha1.wasm
cp moonbit/_build/wasm/release/build/search/search.wasm public/wasm/search.wasm
echo "build ok: public/wasm/sha1.wasm ($(wc -c < public/wasm/sha1.wasm) bytes)"
echo "build ok: public/wasm/search.wasm ($(wc -c < public/wasm/search.wasm) bytes)"
