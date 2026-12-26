#!/bin/sh
# 构建 MoonBit 产物：
#   - public/wasm/sha1.wasm  浏览器工作台 SHA-1 加速（wasm32）
#   - public/wasm/bash.wasm  浏览器工作台 shell 解析器（wasm32）
#   - public/wasm/netcurl.wasm  libcurl 风格网络库（对接 JS 网络代理）
#   - bin/search            搜索命令行工具（native，供本地批处理/调试）
set -e
cd "$(dirname "$0")/.."
MOON_BIN="${MOON_BIN:-$HOME/.moon/bin}"
if [ ! -x "$MOON_BIN/moon" ]; then
  echo "未找到 moon 工具链（$MOON_BIN/moon），可通过 MOON_BIN 指定目录" >&2
  exit 1
fi
# SHA-1 工作台模块（根包，wasm32）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release .)
# 工作台 shell 解析器（bash 子集：管道/重定向/引号/$ 展开）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release ./bash)
# libcurl 风格 wasm 网络库（对接 JS 网络代理）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release ./netcurl)
# SSH 协议栈（curve25519 + ed25519 验签 + chacha20-poly1305 + 密码认证 + exec）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target wasm --release ./ssh)# 搜索命令行工具（native）
(cd moonbit && PATH="$MOON_BIN:$PATH" moon build --target native --release ./search/cli)
mkdir -p public/wasm bin
cp moonbit/_build/wasm/release/build/sha1.wasm public/wasm/sha1.wasm
cp moonbit/_build/wasm/release/build/bash/bash.wasm public/wasm/bash.wasm
cp moonbit/_build/wasm/release/build/netcurl/netcurl.wasm public/wasm/netcurl.wasm
cp moonbit/_build/wasm/release/build/ssh/ssh.wasm public/wasm/ssh.wasm
cp moonbit/_build/native/release/build/search/cli/cli.exe bin/search
chmod +x bin/search
echo "build ok: public/wasm/sha1.wasm ($(wc -c < public/wasm/sha1.wasm) bytes)"
echo "build ok: public/wasm/bash.wasm ($(wc -c < public/wasm/bash.wasm) bytes) — shell 解析器（bash 子集）"
echo "build ok: public/wasm/netcurl.wasm ($(wc -c < public/wasm/netcurl.wasm) bytes) — libcurl 风格网络库"
echo "build ok: public/wasm/ssh.wasm ($(wc -c < public/wasm/ssh.wasm) bytes) — SSH 协议栈"
echo "build ok: bin/search ($(wc -c < bin/search) bytes) — 搜索命令行工具"
