#!/usr/bin/env node
// 引文呈现探针（2026-12-14-02 第 3 件）：AI 答案里的「> 引文 + ——《书名》·章节 出处」要在讲解区（#sheet）
// 与解答区（drill 参考答案 ansblk）现有结构内渲染——复用既有 .md blockquote 样式、零新浮层零布局改动。
// 前端零代码改动，本探针就是第 3 件的验收证据：md() 现有管线把引文行渲染成 <blockquote>、
// 出处行渲染成普通段落，样式值与 styles.css .md blockquote 规则一致（3px 左边线/次级文字色）。
// 跑法：/Users/barry/.nvm/versions/node/v22.23.3/bin/node tools/books-render-probe.js
'use strict'
const { spawn } = require('child_process')
const { chromium } = require('/Users/barry/github/mianba/tools/visual/node_modules/playwright')
const NODE = '/Users/barry/.nvm/versions/node/v22.23.3/bin/node'
const state = JSON.parse(require('fs').readFileSync('/Users/barry/github/mianba/tools/visual/fixture/state.json', 'utf8'))
const jobs = JSON.parse(require('fs').readFileSync('/Users/barry/github/mianba/tools/visual/fixture/jobs.json', 'utf8'))
const PORT = 8827
let pass = 0, fail = 0
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS', n) } else { fail++; console.log('FAIL', n, x ?? '') } }

// 引文样例（自造，非真实书籍内容）：模拟 bookBlock 指令下模型的输出形状
const CITE = `建议选 LSM 系存储引擎，写多读少场景吞吐更稳。

> Sample engines that merge and compact sorted sample files are called probe engines, invented text for this test.

——《样例数据书》·第 3 章 存储与检索`

;(async () => {
  const srv = spawn(NODE, ['server.js'], { cwd: '/Users/barry/github/mianba', env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' })
  await new Promise(r => setTimeout(r, 800))
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await ctx.newPage()
  await page.route('**/api/state', r => r.fulfill({ json: state }))
  await page.route('**/api/jobs**', r => r.fulfill({ json: jobs }))
  await page.route('**/api/codemap/**', r => r.fulfill({ status: 404, json: {} }))
  await page.goto(`http://127.0.0.1:${PORT}/`)
  await page.waitForSelector('#tabs')

  // 解答区：把 fixture state 的 drill 参考答案换成含引文的样例，再进 drill 页（ansFold → .md 管线）
  const st2 = JSON.parse(JSON.stringify(state))
  const d = st2.domains.find(x => x.id === 'd-vis-1')
  d.chat[1].answer = CITE
  await page.unroute('**/api/state')
  await page.route('**/api/state', r => r.fulfill({ json: st2 }))
  // 只差 hash 的 goto 是同文档导航、不重载不重拉 state——先跳 about:blank 再进目标，逼一次整页加载
  await page.goto('about:blank')
  await page.goto(`http://127.0.0.1:${PORT}/#/d/d-vis-1/0`)
  // boot 先画 localStorage 缓存（旧答案、无引文），load() 200 后才换成 st2——等引文真出现，不赌时序；
  // 引文在 <details class=ansblk> 折叠块里（默认收起），可见性等不到，按 attached 等
  await page.waitForSelector('.ansblk .md blockquote', { timeout: 8000, state: 'attached' })
  const a = await page.evaluate(() => {
    const bq = document.querySelector('.ansblk .md blockquote')
    if (!bq) return { found: false }
    const cs = getComputedStyle(bq)
    return { found: true, text: bq.textContent.trim(), border: cs.borderLeftWidth, pad: cs.paddingLeft, color: cs.color }
  })
  ok('A1 解答区引文渲染为 blockquote（既有样式）', a.found)
  ok('A2 引文文字逐字保留', a.found && a.text.includes('called probe engines'), a.text)
  ok('A3 blockquote 样式=既有规则（3px 左边线）', a.found && a.border === '3px', a.border)
  const attr = await page.evaluate(() => document.querySelector('.ansblk .md').textContent)
  ok('A4 出处「《样例数据书》·第 3 章 …」在解答区内可见', attr.includes('——《样例数据书》·第 3 章 存储与检索'))

  // B. 讲解区：showSheet 直接喂含引文的讲解（sheet 用同一 md() 管线）
  {
    const b = await page.evaluate(cite => {
      showSheet({ id: 'probe', term: 'LSM-Tree', src: '样例来源', ctx: '', explain: cite, at: new Date().toISOString() })
      const bq = document.querySelector('#sheet blockquote')
      if (!bq) return { found: false }
      const cs = getComputedStyle(bq)
      return { found: true, text: bq.textContent.trim(), border: cs.borderLeftWidth, sheetText: document.querySelector('#sheet').textContent }
    }, CITE)
    ok('B1 讲解区引文渲染为 blockquote（既有样式）', b.found)
    ok('B2 讲解区出处「——《样例数据书》·章节」可见', b.found && b.sheetText.includes('——《样例数据书》·第 3 章'), '')
    ok('B3 讲解区引文逐字保留', b.found && b.text.includes('called probe engines'), b.text)
    await page.evaluate(() => hideSheet())
  }

  await ctx.close(); await browser.close(); srv.kill()
  console.log(`\n${pass} pass, ${fail} fail`)
  process.exit(fail ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
