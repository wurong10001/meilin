#!/usr/bin/env node
/**
 * 将仓库 plugins/ 目录下的插件打包为系统插件（强制安装、不可卸载）。
 *
 * 读取 plugins/*.js（忽略 README.md 等非 JS 文件），生成 public/system-plugins.js，
 * 把每个插件的源码内联为 window.MEILIN_SYSTEM_PLUGINS 数组，随页面启动强制装载。
 *
 * 用法：node scripts/build-system-plugins.mjs
 * 由 npm run build:plugins 调用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PLUGINS_DIR = path.join(ROOT, 'plugins')
const OUT_FILE = path.join(ROOT, 'public', 'system-plugins.js')

function readMeta(code, fileId) {
  let name = ''
  let desc = ''
  // 插件源码导出对象里的 name / description 字段
  let m = code.match(/\bname\s*:\s*(['"])((?:\\.|(?!\1).)*)\1/)
  if (m) name = JSON.parse('"' + m[2].replace(/"/g, '\\"') + '"')
  if (!name) {
    m = code.match(/@(?:name|plugin-name)\s+([^\n*]+)/)
    if (m) name = m[1].trim()
  }
  m = code.match(/\bdescription\s*:\s*(['"])((?:\\.|(?!\1).)*)\1/)
  if (m) desc = JSON.parse('"' + m[2].replace(/"/g, '\\"') + '"')
  if (!desc) {
    m = code.match(/@(?:description|desc)\s+([^\n*]+)/)
    if (m) desc = m[1].trim()
  }
  return { id: fileId, name: name || fileId, desc: desc || '' }
}

function main() {
  if (!fs.existsSync(PLUGINS_DIR)) {
    console.warn('plugins/ 目录不存在，跳过系统插件打包')
    return
  }
  const files = fs.readdirSync(PLUGINS_DIR)
    .filter((f) => f.endsWith('.js'))
    .sort()
  const entries = []
  for (const file of files) {
    const code = fs.readFileSync(path.join(PLUGINS_DIR, file), 'utf8')
    if (!code.trim()) continue
    const meta = readMeta(code, file.replace(/\.js$/, ''))
    entries.push({ id: meta.id, name: meta.name, desc: meta.desc, code })
  }
  const out = [
    '/* 自动生成：node scripts/build-system-plugins.mjs —— 请勿手工编辑 */',
    '/* 仓库 plugins/ 目录下的插件 → 系统插件（启动时强制安装，不可停用/卸载） */',
    '(function (root) {',
    "  'use strict'",
    '  root.MEILIN_SYSTEM_PLUGINS = ' + JSON.stringify(entries, null, 2),
    "})(typeof globalThis !== 'undefined' ? globalThis : this)",
    ''
  ].join('\n')
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
  fs.writeFileSync(OUT_FILE, out)
  console.log(`已生成 public/system-plugins.js：${entries.length} 个系统插件` +
    (entries.length ? '（' + entries.map((e) => e.name).join('、') + '）' : ''))
}

main()
