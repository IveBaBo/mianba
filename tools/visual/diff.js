#!/usr/bin/env node
// 面霸 UI 视觉回归 · 对照器：current/ vs baseline/ → diff/ 差异图 + report.md
//
// 用法：先 npm run snap（产生 current/），再 npm run diff。
// 全部一致退出码 0；有差异 / 缺文件 / 尺寸不一致退出码 1（可挂验收）。
'use strict'
const fs = require('fs')
const path = require('path')
const { PNG } = require('pngjs')
const pixelmatch = require('pixelmatch')

const DIR = __dirname
const BASELINE = path.join(DIR, 'baseline')
const CURRENT = path.join(DIR, 'current')
const DIFF = path.join(DIR, 'diff')

if (!fs.existsSync(BASELINE)) { console.error('没有 baseline/ —— 先跑 npm run snap -- --baseline'); process.exit(1) }
if (!fs.existsSync(CURRENT)) { console.error('没有 current/ —— 先跑 npm run snap'); process.exit(1) }

fs.rmSync(DIFF, { recursive: true, force: true })
fs.mkdirSync(DIFF, { recursive: true })

const names = [...new Set([...fs.readdirSync(BASELINE), ...fs.readdirSync(CURRENT)])].filter(f => f.endsWith('.png')).sort()
const rows = []
for (const name of names) {
  const bp = path.join(BASELINE, name), cp = path.join(CURRENT, name)
  if (!fs.existsSync(bp) || !fs.existsSync(cp)) {
    rows.push({ name, status: !fs.existsSync(bp) ? '缺基线' : '缺当前', px: null, pct: null })
    continue
  }
  const a = PNG.sync.read(fs.readFileSync(bp)), b = PNG.sync.read(fs.readFileSync(cp))
  if (a.width !== b.width || a.height !== b.height) {
    rows.push({ name, status: `尺寸不一致 ${a.width}x${a.height} vs ${b.width}x${b.height}`, px: null, pct: null })
    fs.copyFileSync(cp, path.join(DIFF, name))
    continue
  }
  const out = new PNG({ width: a.width, height: a.height })
  const px = pixelmatch(a.data, b.data, out.data, a.width, a.height, { threshold: 0.1 })
  const total = a.width * a.height
  const pct = (px / total * 100)
  if (px > 0) fs.writeFileSync(path.join(DIFF, name), PNG.sync.write(out))
  rows.push({ name, status: px === 0 ? '一致' : '有差异', px, pct })
}

const bad = rows.filter(r => r.status !== '一致')
const fmt = r => `| ${r.name} | ${r.status} | ${r.px == null ? '—' : r.px} | ${r.pct == null ? '—' : r.pct.toFixed(4) + '%'} |`
const report = [
  `# 视觉回归对照报告`,
  ``,
  `- 时间：${new Date().toISOString()}`,
  `- 基线：baseline/（${fs.readdirSync(BASELINE).filter(f => f.endsWith('.png')).length} 张）`,
  `- 当前：current/（${fs.readdirSync(CURRENT).filter(f => f.endsWith('.png')).length} 张）`,
  `- 结果：**${rows.length - bad.length}/${rows.length} 一致**${bad.length ? `，${bad.length} 处不一致（差异图见 diff/）` : ''}`,
  ``,
  `| 截图 | 状态 | 差异像素 | 占比 |`,
  `| --- | --- | --- | --- |`,
  ...(bad.length ? rows.filter(r => r.status !== '一致').map(fmt).concat(rows.filter(r => r.status === '一致').length > 0 ? ['| …（其余 N 张完全一致，略） | 一致 | 0 | 0% |'.replace('N', String(rows.length - bad.length))] : []) : rows.map(fmt)),
  ``,
].join('\n')
fs.writeFileSync(path.join(DIR, 'report.md'), report)

for (const r of rows) console.log(`${r.status === '一致' ? '  ok  ' : ' DIFF '} ${r.name}${r.px ? `  ${r.px}px (${r.pct.toFixed(4)}%)` : r.px === 0 ? '' : '  ' + r.status}`)
console.log(`\n${rows.length - bad.length}/${rows.length} 一致${bad.length ? `；差异图与明细见 tools/visual/diff/ 与 tools/visual/report.md` : ''}`)
process.exit(bad.length ? 1 : 0)
