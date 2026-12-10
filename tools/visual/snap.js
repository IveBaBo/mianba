#!/usr/bin/env node
// 面霸 UI 视觉回归 · 截图器（第 0 期地基）
//
// 用法：
//   npm run snap              # 截图到 current/（与 baseline/ 对照用）
//   npm run snap -- --baseline # 截图到 baseline/（首次建基线 / 殿下批准后重建基线）
//
// 工作方式：
//   1. 起真 server.js（静态文件保真），端口默认 8799，MIANBA_VIS_PORT 可改；
//   2. Playwright 在浏览器侧拦截 /api/*：state/jobs 全部来自 fixture/ 脱敏占位数据，
//      真实 data/state.json 的请求根本不会发出网卡；PUT /api/state 与 POST /api/chat
//      也被拦截并计数——正常应为 0，非 0 说明 fixture 不完整（页面触发了写/AI 调用）；
//   3. 逐路由 × 深浅主题 × 双分辨率截图（全页），animations:'disabled' 冻结动效。
//
// 运行时要求 Node >= 18（本机默认 node 是 16，package.json 的 scripts 已指向 nvm 的 v22）。
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { chromium } = require('playwright')

const ROOT = path.join(__dirname, '..', '..')          // mianba 仓库根
const PORT = Number(process.env.MIANBA_VIS_PORT) || 8799
const BASE = `http://127.0.0.1:${PORT}`
const THEMES = ['light', 'dark']
const VIEWPORTS = [
  { name: '390x844', width: 390, height: 844 },   // 移动档
  { name: '1280x900', width: 1280, height: 900 }, // 桌面档
]
const [, major] = process.version.match(/^v(\d+)/) || []
if (Number(major) < 18) { console.error(`需要 Node >= 18（当前 ${process.version}）。本机用：nvm use 22`); process.exit(1) }

const routes = JSON.parse(fs.readFileSync(path.join(__dirname, 'routes.json'), 'utf8'))
const state = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture', 'state.json'), 'utf8'))
const jobs = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture', 'jobs.json'), 'utf8'))
const jobDetails = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture', 'job-details.json'), 'utf8'))
const toBaseline = process.argv.includes('--baseline')
const OUT = path.join(__dirname, toBaseline ? 'baseline' : 'current')

// ---------- 脱敏守卫：真实 state 的字符串值不得出现在 fixture 里 ----------
// fixture 是照 data/state.json 的形状手工写的占位数据；这道守卫把纪律自动化——
// 真实文件里所有 ≥8 字符的字符串叶子（公司名/简历正文/JD 等）逐个对 fixture 全文做子串检查。
function sanitizeGuard() {
  const realPath = path.join(ROOT, 'data', 'state.json')
  if (!fs.existsSync(realPath)) return '真实 state.json 不存在，守卫空跑'
  const leaves = []
  ;(function walk(v) {
    if (typeof v === 'string') { const s = v.trim(); if (s.length >= 8) leaves.push(s) }
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x)
  })(JSON.parse(fs.readFileSync(realPath, 'utf8')))
  const hay = JSON.stringify({ state, jobs, jobDetails })
  const hits = leaves.filter(s => hay.includes(s))
  if (hits.length) {
    console.error(`脱敏守卫失败：${hits.length} 条真实数据串进了 fixture，例如：${hits[0].slice(0, 40)}…`)
    process.exit(1)
  }
  return `已对 ${leaves.length} 条真实字符串叶子做子串检查，0 命中`
}

// ---------- 起本地 server（只服务静态文件；/api/* 被浏览器侧拦截，到不了这里） ----------
function startServer() {
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), LLM_KEY: '' }, stdio: 'ignore',
  })
  const deadline = Date.now() + 15000
  return new Promise((ok, fail) => {
    ;(async function poll() {
      try { const r = await fetch(`${BASE}/manifest.json`); if (r.ok) return ok(child) } catch {}
      if (Date.now() > deadline) { child.kill(); return fail(new Error('server 15s 没起来')) }
      setTimeout(poll, 200)
    })()
  })
}

// ---------- 拦截 /api/*：fixture 喂给页面，写与 AI 调用拦下计数 ----------
function installApiMocks(context, counters) {
  return context.route('**/*', route => {
    const u = new URL(route.request().url())
    if (!u.pathname.startsWith('/api/')) return route.continue() // 静态文件走真 server
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (u.pathname === '/api/state' && route.request().method() === 'GET') return json(state)
    if (u.pathname === '/api/state') { counters.puts++; return json({ ok: true }) }
    if (u.pathname === '/api/jobs') {
      const id = u.searchParams.get('id')
      if (!id) return json(jobs)
      const base = jobs.find(j => j.id === id)
      const detail = jobDetails[id]
      if (base || detail) return json({ ...base, ...detail })
      return json({ error: 'job not found' }, 404)
    }
    if (u.pathname === '/api/chat') { counters.chats++; return json({ content: '(visual-test AI stub — fixture 不完整才会看到这条)' }) }
    if (u.pathname.startsWith('/api/codemap')) return json({ error: 'no codemap in visual test' }, 404) // 对齐本地无 CODEMAP_DIR 的行为
    return json({ error: 'not mocked' }, 404)
  })
}

async function main() {
  console.log(`[sanitize] ${sanitizeGuard()}`)
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const server = await startServer()
  const counters = { puts: 0, chats: 0, pageErrors: [] }
  const browser = await chromium.launch()
  let n = 0
  try {
    for (const vp of VIEWPORTS) for (const theme of THEMES) for (const r of routes) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1,
        colorScheme: theme, locale: 'zh-CN', timezoneId: 'Asia/Shanghai',
      })
      // 在任何页面脚本之前落主题/语言（applyTheme 读 localStorage；显式 light/dark 避开 auto 的系统偏好歧义）
      await ctx.addInitScript(([t]) => {
        localStorage.setItem('mianba.theme', t)
        localStorage.setItem('mianba.lang', 'zh')
      }, [theme])
      await installApiMocks(ctx, counters)
      const page = await ctx.newPage()
      page.on('pageerror', e => counters.pageErrors.push(`${r.name}/${theme}/${vp.name}: ${e.message}`))
      await page.goto(BASE + '/' + r.hash)
      // 通用就绪：state 落地（J 已拉到、无加载骨架）；特化条件见 routes.json
      await page.waitForFunction(sel => {
        if (typeof J === 'undefined' || J === null) return false
        const root = sel ? document.querySelector(sel) : document.querySelector('#app')
        return root && !root.querySelector('.loading') && !document.querySelector('#app > .loading')
      }, r.waitNoLoading || null, { timeout: 15000 })
      if (r.waitFn) await page.waitForFunction(new Function(`return (${r.waitFn})()`), null, { timeout: 15000 })
      await page.evaluate(() => document.fonts.ready)
      await page.waitForTimeout(300) // 字体/布局沉降
      await page.screenshot({ path: path.join(OUT, `${r.name}-${theme}-${vp.name}.png`), fullPage: true, animations: 'disabled' })
      n++
      console.log(`  [${String(n).padStart(3)}/${routes.length * THEMES.length * VIEWPORTS.length}] ${r.name}-${theme}-${vp.name}`)
      await ctx.close()
    }
  } finally {
    await browser.close().catch(() => {})
    server.kill()
  }
  console.log(`\n[done] ${n} 张截图 → ${path.relative(ROOT, OUT)}/`)
  console.log(`[guard] PUT /api/state ×${counters.puts}（应 0） · POST /api/chat ×${counters.chats}（应 0）`)
  if (counters.pageErrors.length) { console.error('[pageerror]'); counters.pageErrors.forEach(e => console.error('  ' + e)); process.exitCode = 1 }
  if (counters.puts || counters.chats) process.exitCode = 1
}
main().catch(e => { console.error(e); process.exit(1) })
