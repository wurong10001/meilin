#!/usr/bin/env node
/**
 * 将仓库 plugins/ 目录下的插件打包为系统插件（强制安装、不可卸载）。
 *
 * 同时支持 .js 与 .ts 插件：
 *  - .js：内容直接作为插件表达式（导出 { name, description, init(api) }）
 *  - .ts：用 esbuild 转译；约定 default export 为插件对象
 * 生成 public/system-plugins.js，把每个插件源码内联为
 * window.MEILIN_SYSTEM_PLUGINS 数组，随页面启动强制装载。
 *
 * 用法：node scripts/build-system-plugins.mjs（由 npm run build:plugins 调用）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import os from 'node:os'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PLUGINS_DIR = path.join(ROOT, 'plugins')
const OUT_FILE = path.join(ROOT, 'public', 'system-plugins.js')

function esbuildBin() {
  try {
    return require.resolve('esbuild/bin/esbuild')
  } catch {
    return path.join(ROOT, 'node_modules', '.bin', 'esbuild')
  }
}

function transformTs(file) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meilin-plugin-'))
  const outFile = path.join(tmpDir, 'out.js')
  const wrapper = path.join(tmpDir, 'entry.ts')
  const abs = path.join(PLUGINS_DIR, file).replace(/\\/g, '/')
  const entry = `import plugin from ${JSON.stringify(abs)}\n;(globalThis as any).__MEILIN_PLUGIN__ = plugin\n`
  fs.writeFileSync(wrapper, entry)
  try {
    execFileSync(esbuildBin(), [
      wrapper, '--bundle', '--format=iife', '--platform=browser',
      '--target=es2019', '--outfile=' + outFile
    ], { cwd: tmpDir, stdio: ['ignore', 'pipe', 'pipe'] })
    const code = fs.readFileSync(outFile, 'utf8')
    // 把 IIFE 包成插件表达式：先运行注入全局，再把全局值作为插件对象返回
    return '(() => {\n' + code + '\nreturn globalThis.__MEILIN_PLUGIN__\n})()'
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function readQuoted(code, key) {
  const re = new RegExp('\\b' + key + '\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\')')
  const m = code.match(re)
  if (!m) return ''
  try { return JSON.parse(m[1].replace(/^'/, '"').replace(/'$/, '"').replace(/\\'/g, "'")) } catch { return m[1].slice(1, -1) }
}

function readMeta(code, fileId) {
  let name = readQuoted(code, 'name')
  let desc = readQuoted(code, 'description') || readQuoted(code, 'desc')
  if (!name) {
    const m = code.match(/@(?:name|plugin-name)\s+([^\n*]+)/)
    if (m) name = m[1].trim()
  }
  if (!desc) {
    const m = code.match(/@(?:description|desc)\s+([^\n*]+)/)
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
    .filter((f) => f.endsWith('.js') || f.endsWith('.ts'))
    .sort()
  const entries = []
  for (const file of files) {
    const raw = fs.readFileSync(path.join(PLUGINS_DIR, file), 'utf8')
    if (!raw.trim()) continue
    const code = file.endsWith('.ts') ? transformTs(file) : raw
    const meta = readMeta(raw, file.replace(/\.(js|ts)$/, ''))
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
  console.log(`已生成 public/system-plugins.js：${entries.length} 个系统插件（` +
    entries.map((e) => e.name).join('、') + '）')
}

main()
