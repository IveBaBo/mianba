// 面霸前端：原生 JS，hash 路由，整份状态存服务端。
// APK 壳桥 glue（第 1 期）：Android WebView 不带 Web Speech API，而 route() 首行就调
// speechSynthesis.cancel()。壳端已在页面加载时注入同款 shim，这里在脚本最早时机再垫一次
// （双保险，防注入晚于脚本执行）。Chrome/Safari 有原生 API 时不进此分支——PWA 行为零变化。
;(function () {
  const B = window.MianbaBridge
  if (!B || window.speechSynthesis) return
  const U = function (t) {
    this.text = t == null ? '' : String(t)
    this.lang = 'zh-CN'; this.rate = 1; this.pitch = 1; this.volume = 1; this.voice = null
    this.onstart = this.onend = this.onerror = null
  }
  window.SpeechSynthesisUtterance = U
  window.speechSynthesis = {
    pending: false, speaking: false, paused: false,
    cancel: () => { try { B.ttsStop() } catch {} },
    speak: u => { try { B.ttsSpeak(u && u.text != null ? String(u.text) : '', (u && u.lang) || 'zh-CN') } catch {} },
    pause: () => {}, resume: () => {}, getVoices: () => []
  }
})()
const $ = s => document.querySelector(s)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const txt = v => Array.isArray(v) ? v.join('\n') : v // AI 偶尔把字符串字段返回成数组

// ---------- 忙锁（「AI思考中」第 1 期：解锁）----------
// 单布尔静默吞一切 → per-target Map：同 key 在跑提示不排队，不同 key 并行，并发上限 MAX_AI。
// key 粒度（方案 §3）：deep:<recId>｜ans:<domId>:<i>｜trans:<定位串>｜drill:<domId>（对话流整域一把）｜
// gap:<tid>:<i>（学习资料与问答同条互斥）｜card:<domId>（facts/大纲/小节同域互斥）、card:from:<tid>:<i>（从岗位建卡）｜
// explain:<term>｜note:<noteId>｜t:<tid>（定制简历/面经/识别领域同岗互斥）｜analyze（建目标）｜pdf（导入 PDF）｜
// iv（模拟面试——沉浸单飞，决策 4：第 3 期再议）
let busyM = new Map() // key → { t0, label }
let busy = false // 兼容镜像：= 在途 AI 任务非空。busybar 可见性与外部观测（例池 harness/控制台）沿用；锁逻辑一律走 busyM
let busyDone = [] // 最近完成（第 2 期任务面板，内存级）：新在后，只留 3 条；刷新即丢——结果本体已随 save 落 S
let panelOpen = false // 轻任务面板开合态：busybar 点击展开，busyM 清空自动收
const MAX_AI = 3 // 并发上限（方案决策 1/2 推荐值）：server 零频控，前端把「同时长跑」限在 3
let busyTick = null // busybar 唯一秒表：多任务时计「最长在途任务」已跑秒数；面板开着时顺带每秒重画（各行各自计时）
let saveN = 0 // 在途纯保存计数（withSave）：回前台盲拉守卫用——待写变更没落盘前不拉 state 覆盖内存

// ---------- 主题：默认跟随系统，可手动锁定深/浅 ----------
const themeState = () => localStorage.getItem('mianba.theme') || 'auto'
function applyTheme() {
  const t = themeState()
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  // UI 第 1 期 token 底座：styles.css 双主题靠 .light/.dark 类切换（钉具体类，覆盖媒体兜底）；手动锁定浅/深从此真生效
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.classList.toggle('light', !dark)
  let m = document.querySelector('meta[name="theme-color"]:not([media])')
  if (!m) { m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m) }
  m.content = dark ? '#0F1115' : '#F6F7F9' // token 值（--bg）
}
function setTheme(t) { localStorage.setItem('mianba.theme', t); applyTheme(); route() }
applyTheme() // 脚本一加载就应用，避免闪一下系统主题
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (themeState() === 'auto') applyTheme() })

// ---------- 语言：默认中文，可切英文；UI 文案与 AI 输出语言都跟着走 ----------
const langState = () => localStorage.getItem('mianba.lang') || 'zh'
const L = (zh, en) => langState() === 'en' ? (en ?? zh) : zh // 内联双语：中文原文 + 英文对照，缺英文时回落中文
const voiceLang = () => langState() === 'en' ? 'en-US' : 'zh-CN' // 语音识别/朗读跟界面语言
const TABS = { home: ['首页', 'Home'], jobs: ['岗位', 'Jobs'], practice: ['练习', 'Practice'], me: ['我的', 'Me'] }
function applyLang() {
  document.documentElement.lang = langState() === 'en' ? 'en' : 'zh-CN'
  document.title = L('面霸', 'Mianba')
  document.querySelectorAll('#tabs a').forEach(a => { const p = TABS[a.dataset.t]; if (p) a.querySelector('.tlabel').textContent = L(...p) })
  renderBusy() // busybar 文案随在途任务数走（0/1 个「AI 思考中」，≥2 个「AI 任务 N 个」），切语言顺带刷新
  // 划词条按钮按 data-i 定位（#5：原来靠 chip 数量===2 猜位置，多一个按钮就错位）；
  // B3 二期（2026-12-20-01）：图标已是 svg，只刷 .slabel 文字不碰图标节点
  const be = $('#selbar [data-i=explain] .slabel'); if (be) be.textContent = L('讲解', 'Explain')
  const bn = $('#selbar [data-i=note] .slabel'); if (bn) bn.textContent = L('记笔记', 'Save note')
  const ls = $('#app .loading small'); if (ls) ls.textContent = L('加载中…', 'Loading…')
  const qs = $('#qsearch'); if (qs) qs.setAttribute('aria-label', L('快速搜索', 'Quick search')) // 6e B5：dialog 标签随语言（openSearch 开层时也刷）
  const sh = $('#sheet'); if (sh) sh.setAttribute('aria-label', L('AI 讲解', 'AI explanation')) // B5 延伸（2026-12-24-01）：sheet dialog 标签随语言（showSheet 开层时也刷）
  const sb = $('#selbar'); if (sb) sb.setAttribute('aria-label', L('划词工具条', 'Selection toolbar')) // B5 延伸：selbar toolbar 标签随语言
}
function setLang(l) { localStorage.setItem('mianba.lang', l); applyLang(); route() }
applyLang() // 静态骨架先翻好；页面内字符串在各自渲染处 L()，切语言走 route() 重画

// ---------- 划词讲解 + 概念笔记 ----------
let selInfo = null
document.addEventListener('selectionchange', () => {
  setTimeout(() => {
    const bar = $('#selbar')
    if (!bar) return
    const sel = getSelection()
    const t = sel?.toString().trim()
    const ok = t && t.length >= 3 && t.length <= 80 && sel.anchorNode?.parentElement?.closest?.('.md, .card')
    bar.classList.toggle('show', !!ok)
    if (ok) selInfo = { term: t, src: (document.querySelector('h1')?.textContent || '').replace(/^\d+\. /, '').trim(), ctx: ctxOfSel(sel, t) }
  }, 250)
})

// 划词上下文（plan-2026-11-30-01 §3.3）：选区锚点所在段落（[[术语]] 则取 span 父元素）的文本，
// 词前后各约 150 字、总 ≤300 字——讲解从「通用释义」变「就着你正在读的这段话讲」。
// 任何取不到（跨节点、表格杂讯、老浏览器缺 API）都静默置空：采集失败绝不能炸掉划词主流程
const ctxAround = (block, term) => {
  const text = String(block?.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const at = text.indexOf(term)
  return at < 0 ? text.slice(0, 300)
    : text.slice(Math.max(0, at - 150), Math.min(text.length, at + String(term).length + 150)).slice(0, 300)
}
const ctxOfSel = (sel, term) => {
  try {
    const n = sel?.anchorNode
    const el = n?.nodeType === 3 ? n.parentElement : n // 文本节点取父元素，元素节点取自身
    return ctxAround(el?.closest?.('p, li, td, th, blockquote, div') || el?.closest?.('.md, .card'), term) // 锚点所在最小块，兜底阅读区
  } catch { return '' }
}
const elCtx = el => {
  try { return ctxAround(el?.parentElement, el?.textContent?.trim()) } catch { return '' }
}

function termExplain(el) { explainTerm(el.textContent.trim(), undefined, elCtx(el)) }

function explainTerm(term, src, ctx) {
  withBusy('explain:' + term, async () => {
    const from = src || selInfo?.src || L('阅读中', 'Reading')
    const explain = await chat(P.explain,
      [{ role: 'user', content: `${L('概念', 'Concept')}: ${term}\n${L('来源', 'Source')}: ${from}\n${L('划词上下文', 'Selection context')}:\n${ctx || L('（无）', '(none)')}${projectsBlock()}` }],
      { max_tokens: 4096, temperature: 0.4 }) // 快速档：目标 ≤400 字，low 默认档不动；4096 上限零成本保险，截断仍走 chat() alert
    // 每次讲解都入历史（同一个词重复讲也各记一条，靠时间区分）；sheet 直接展示这份记录，译文也挂在它上面；
    // ctx 随 rec 落库（老记录无此字段按「无上下文」处理，零迁移）
    S.explains ??= []
    const rec = { id: crypto.randomUUID(), term, explain, src: from, ctx: ctx || '', at: new Date().toISOString() }
    S.explains.push(rec)
    showSheet(rec)
    await save()
  }, { doneHash: location.hash || '#/' }) // 异页完成：sheet 虽全局弹出，toast 补「查看」跳回划词处
}

// pin：固定期间讲解区不收起、层级最上，拖到哪儿就停哪儿；取消 pin 回默认底部
let sheetPin = false
let sheetTrigger = null // B5 延伸（2026-12-24-01，qsTrigger 口径）：打开时记触发元素（划词「讲解」钮等），关闭时回收
const sheetFocusEnd = () => { const sh = $('#sheet'); if (sh?.classList.contains('show')) sh.focus() } // rework#1 第三枪：开层过渡收尾补聚焦；层已收（关层反向过渡的 end）则空操作
function showSheet(rec) {
  const sh = $('#sheet')
  const a = document.activeElement // B5 延伸：先记触发元素再动焦点（重开时旧值作废；焦点已在浮层内不算触发）
  sheetTrigger = a && a !== document.body && !sh.contains(a) ? a : null
  if (!sheetPin) resetSheetPos() // #3：未 pin 时新讲解回默认底部位置；pin 期间保持用户摆的位置
  document.body.classList.add('sheetopen') // 浮层单宿主（第 3 期 §4）：讲解在场时 busybar 收 8px 圆点让位
  sh.innerHTML = `<div class="card md"><div class=shead id=shead><span class=shandle><b>${esc(rec.term)}</b> <small style="display:inline">${esc(rec.src)}</small></span><button class="chip ${sheetPin ? 'on' : ''}" onclick="togglePin()">📌</button></div>${md(rec.explain)}
${hasEn(rec) ? `<div class="md tren">${md(rec.en)}</div>` : transHTML(rec, `trExplain(this, '${rec.id}')`)}
<div class=chips>${deepHTML(rec)}<button class="chip on" onclick="noteTerm(${esc(JSON.stringify(rec.term))}, ${esc(JSON.stringify(rec.deep || rec.explain || ''))}, ${esc(JSON.stringify(rec.src))})">${L('📒 记到笔记', '📒 Save to notes')}</button><button class="chip" onclick="location.hash='#/history'">${L('🕘 历史', '🕘 History')}</button><button class="chip" onclick="hideSheet()">${L('收起', 'Dismiss')}</button></div></div>`
  sh.classList.add('show')
  sh.setAttribute('aria-label', L('AI 讲解', 'AI explanation')) // B5 延伸：dialog 标签随语言（静态骨架由 applyLang 兜，同 openSearch 口径）
  // B5 延伸：焦点入浮层——落点=容器自身（tabindex=-1，index.html）：内容无输入框、收起钮在 chips 尾部（聚焦会跳滚动），
  // 聚焦 dialog 根报 label，Tab 自然序达 pin/内容/收起。#sheet 的 visibility 走过渡（styles.css 既有 var(--dur-2)=200ms）：
  // 过渡钟未起步的 p=0 窗口 computed 仍 hidden、focus 无效——高负载帧能把前两枪全推进该窗口，若无第三枪则该次开层
  // 焦点永不入浮层（rework#1：蔡荃复跑 8 次 5 败的根因）。三道幂等重试：①同步一枪（pin 重开已可见、
  // reduced-motion 时长压 .01ms 即翻时即中）②双 rAF（常规帧 ~2 帧后钟已走起即中）③transitionend 一次性兜底——
  // 无论钟何时起步，t=1 时必已 visible，保证有恢复路径；子元素过渡冒泡的 end 同样晚于钟起步故安全，
  // 关层反向过渡的 end 被 .show 守卫拦成空操作
  sh.focus()
  requestAnimationFrame(() => requestAnimationFrame(() => sh.focus()))
  sh.addEventListener('transitionend', sheetFocusEnd, { once: true })
  bindSheetDrag()
}
function togglePin() {
  sheetPin = !sheetPin
  const sh = $('#sheet')
  sh?.classList.toggle('pin', sheetPin)
  sh?.querySelector('.shead .chip')?.classList.toggle('on', sheetPin)
  if (!sheetPin) resetSheetPos()
}
const resetSheetPos = () => { const sh = $('#sheet'); if (sh) sh.style.left = sh.style.top = sh.style.right = sh.style.bottom = sh.style.transform = sh.style.transition = '' }
const hideSheet = () => {
  if (sheetPin) { // pin 期间收起动作不生效
    getSelection()?.removeAllRanges?.()
    $('#selbar')?.classList.remove('show')
    return
  }
  const sh = $('#sheet')
  sh?.classList.remove('show')
  document.body.classList.remove('sheetopen')
  resetSheetPos()
  getSelection()?.removeAllRanges?.()
  $('#selbar')?.classList.remove('show')
  // B5 延伸：关层焦点回收触发元素（closeSearch 口径）——元素仍在 DOM 才回收；已随导航重画则自然回落 body（与旧行为一致）；
  // 触发元素=selbar 钮时它刚随本函数开始淡出：关层过渡未完期间仍 computed visible 可聚焦，back.focus() 会短暂落在淡出中的
  // 钮上，过渡收尾 visibility 翻 hidden 后浏览器把焦点修正回 body——终态与回落 body 一致（rework#1 注释校准）
  const back = sheetTrigger
  sheetTrigger = null
  if (back && back.isConnected) back.focus()
  else if (sh && sh.contains(document.activeElement)) document.activeElement.blur() // 无触发元素：不留焦点在已藏浮层内，回落 body
}
// 拖动：抓标题区整块拖。Pointer Events 一套同时覆盖桌面鼠标和移动端触摸
function bindSheetDrag() {
  const sh = $('#sheet'), h = $('#shead')
  if (!sh || !h) return
  h.addEventListener('pointerdown', e => {
    if (e.target.closest('button') || (e.button != null && e.button > 0)) return // 按钮上的按下留给点击
    const r = sh.getBoundingClientRect() // 从当前视觉位置接管，改成 left/top 绝对定位
    sh.style.transition = 'none' // 拖动中不做位移动画
    sh.style.left = r.left + 'px'; sh.style.top = r.top + 'px'
    sh.style.right = 'auto'; sh.style.bottom = 'auto'; sh.style.transform = 'none'
    const sx = e.clientX, sy = e.clientY
    // 捕获后移出标题区也能继续拖；#2 兜底：老浏览器没有（或拒绝）setPointerCapture 就退回听 window
    let carrier = h
    if (typeof h.setPointerCapture === 'function') { try { h.setPointerCapture(e.pointerId) } catch (err) { carrier = window } }
    else carrier = window
    const ctl = new AbortController() // #1：up/cancel/失捕任一出口都收监听并清 transition，打断不留残渣
    const mv = ev => { // 别拖出屏幕
      sh.style.left = Math.min(Math.max(4, r.left + ev.clientX - sx), Math.max(4, innerWidth - r.width - 4)) + 'px'
      sh.style.top = Math.min(Math.max(4, r.top + ev.clientY - sy), Math.max(4, innerHeight - 24)) + 'px'
    }
    const up = () => { ctl.abort(); sh.style.transition = '' }
    carrier.addEventListener('pointermove', mv, { signal: ctl.signal })
    carrier.addEventListener('pointerup', up, { signal: ctl.signal })
    carrier.addEventListener('pointercancel', up, { signal: ctl.signal })
    if (carrier === h) h.addEventListener('lostpointercapture', up, { signal: ctl.signal })
  })
}

// ---------- 深度讲解：挂 rec.deep 持久化（m.answer 同法零迁移），译 EN 仍译快速档（决策 3） ----------
// 骨架照 answerDrill：withBusy / 禁用变「深度讲解中…约 1-3 分钟」/ 成功就地 outerHTML 换 deepFold(rec, open=true)
// ——刚等了 1-3 分钟，再给个收起的折叠是惩罚；复看与历史页重渲染默认收起 / 失败 finally 恢复可重点 /
// save 失败 #7 惯例告知仅内存。就地替换不重画 showSheet：pin 位置、拖动坐标、滚动全不动
const hasDeep = rec => rec?.deep != null && String(rec.deep).trim() !== ''
const deepFold = (rec, open) => `<details class=deepblk${open ? ' open' : ''}><summary>${L('深度讲解', 'Deep dive')}</summary><div class="md">${md(rec.deep)}</div></details>`
const deepHTML = rec => hasDeep(rec) ? deepFold(rec, false)
  : `<button class="chip" onclick="deepExplain(this, '${rec.id}')">${L('深度讲解', 'Deep dive')}</button>`
async function deepExplain(btn, id) {
  const rec = (S.explains || []).find(e => e.id === id)
  if (!rec || hasDeep(rec)) return
  withBusy('deep:' + id, async () => {
    btn.disabled = true
    btn.textContent = L('深度讲解中…约 1-3 分钟', 'Deep dive running… about 1-3 min')
    try {
      const r = await chatFull(P.deepExplain,
        [{ role: 'user', content: `${L('概念', 'Concept')}: ${rec.term}\n${L('来源', 'Source')}: ${rec.src || ''}\n${L('划词上下文', 'Selection context')}:\n${rec.ctx || L('（无）', '(none)')}${projectsBlock()}` }],
        { max_tokens: 24576, temperature: 0.4, reasoning_effort: 'high' }) // 生成档硬标准：与解答同档（24576=server 应用封顶）
      if (r.truncated) throw new Error(L('内容达到长度上限被截断了，建议重试或让它分段继续', 'Output hit the length limit and was truncated — retry or ask it to continue'))
      if (!String(r.content ?? '').trim()) throw new Error(L('AI 返回了空讲解，再试一次', 'AI returned an empty explanation, try again'))
      rec.deep = r.content
      try { await save() } catch (e) {
        pageErr(L('深度讲解已生成但保存失败——目前只在本页内存里，刷新后会丢，稳定后重新点深度讲解即可入库：', 'The deep dive was generated but the save failed — it lives only in this page\'s memory and will be lost on refresh; tap Deep dive again once stable to persist it: ') + e.message)
      }
      btn.outerHTML = deepFold(rec, true)
    } finally {
      // LLM 失败（含截断/空讲解）：deep 仍空，恢复按钮可重点；save 失败已入内存：就地补展开的折叠。
      // 成功路径按钮已被 outerHTML 替换脱离 DOM（isConnected=false）无事可做——同 translateRec/answerDrill finally 双分支
      if (btn.isConnected) {
        if (!hasDeep(rec)) { btn.disabled = false; btn.textContent = L('深度讲解', 'Deep dive') }
        else btn.outerHTML = deepFold(rec, true)
      }
    }
  }, { doneHash: location.hash || '#/' }) // 异页完成（历史页/别的页发起）：折叠挂 rec.deep，通知跳回发起页即见
}

function noteTerm(term, explain, src) {
  withSave(async () => {
    S.notes ??= []
    if (S.notes.some(n => n.term === term)) { hideSheet(); return toast(L('这个概念已在笔记本里', 'Already in your notes')) }
    S.notes.push({ id: crypto.randomUUID(), term, explain, src: src || selInfo?.src || '', at: new Date().toISOString() })
    await save()
    hideSheet()
    toast(L('已记入笔记本', 'Saved to notes'))
  })
}

let S = { resume: '', targets: [] }
let ready = false // state 没加载完不渲染，避免空状态闪现（这个窗口期保存会把数据清空）
let J = null // 岗位雷达：null 加载中，false 服务器没接巡检数据
const jf = { view: 'todo', sort: 'new', q: '', sel: null }

async function api(url, body, method = body ? 'POST' : 'GET', timeout = 30_000) {
  // P2-3'：没有超时的 fetch 会把 busy 永久挂死（断网/挂起时按钮再也点不动）。默认 30s，
  // LLM 长调用由调用方传与服务端同式的超时；超时/断网都翻成可读错误交给 withBusy 弹出。
  const sig = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(timeout) : undefined // 老浏览器没这 API 就退回无超时（不炸）
  let r
  try {
    r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), ...(sig && { signal: sig }) })
  } catch (e) {
    throw new Error(e?.name === 'TimeoutError' || e?.name === 'AbortError'
      ? L('请求超时（', 'Request timed out (') + Math.round(timeout / 1000) + L(' 秒），请重试', 's) — please retry')
      : L('网络错误：', 'Network error: ') + (e?.message || e))
  }
  const j = await r.json()
  if (!r.ok) throw new Error(j.error || r.statusText)
  return j
}
// LLM 调用的前端超时与 server.js 服务端同式对齐（封顶 10 分钟、下限 2 分钟、随 max_tokens 放宽），
// 前端不在服务端放弃之前先放弃；不知道 max_tokens 的按服务端默认 2048 算
const llmTimeout = mt => Math.min(600_000, Math.max(120_000, 60_000 + (Number.isFinite(Number(mt)) ? Number(mt) : 2048) * 60))
// localStorage 缓存（手机走中继链路慢，缓存让第二次打开秒出页面；v 变了就作废重来）
const CACHE_V = 4 // 4：jobs 改瘦列表（无 jd/score_reason 正文），旧的全量缓存作废
const cache = {
  get k() { return 'mianba.v' + CACHE_V },
  read() { try { return JSON.parse(localStorage.getItem(this.k) || 'null') } catch { return null } },
  write(d) { try { localStorage.setItem(this.k, JSON.stringify({ v: CACHE_V, d })) } catch { /* 装满就算了 */ } },
}
// state 条件拉取（2026-12-04-01，P1-3'/N8）：内存存上次 200 的 ETag（刷新即丢，不进 localStorage——
// 缓存里的 S 可能落后服务端，重启后首拉必须无条件 200 对齐）。load 带 If-None-Match，304 空体=服务端
// 内容没变，直接沿用内存 S：零重解析、零重画、零 body 传输；200 才换 S、记新 ETag、写 localStorage 缓存。
// 不复用 api()：它无条件 r.json()，304 空体会炸；错误翻译同式（超时/断网/非 2xx 文案与 api() 一字不差）。
// 返回 false=304（沿用内存），true=200（换新）——切前台据此跳过重画；启动路径首拉无 ETag 恒 200 不受影响
let stateETag = null
const load = async () => {
  const sig = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(30_000) : undefined // 老浏览器没这 API 就退回无超时（不炸），同 api()
  let r
  try {
    r = await fetch('/api/state', { ...(stateETag && { headers: { 'If-None-Match': stateETag } }), ...(sig && { signal: sig }) })
  } catch (e) {
    throw new Error(e?.name === 'TimeoutError' || e?.name === 'AbortError'
      ? L('请求超时（', 'Request timed out (') + Math.round(30_000 / 1000) + L(' 秒），请重试', 's) — please retry')
      : L('网络错误：', 'Network error: ') + (e?.message || e))
  }
  if (r.status === 304) return false
  const j = await r.json()
  if (!r.ok) throw new Error(j.error || r.statusText)
  S = j
  stateETag = (typeof r.headers?.get === 'function' ? r.headers.get('etag') : null) || null // 响应没带头/极老 fetch 无 headers 对象（cm 桩即此类）：置 null 退回无条件拉取，降级不炸
  cache.write({ state: S, jobs: J && J !== false ? J : cache.read()?.d?.jobs })
  return true
}
// save 串行化（「AI思考中」第 0 期安全地基）：并发 fetch 可能走浏览器不同连接、PUT 乱序到达，
// 后发的旧快照会覆盖先发的新数据。排队链——新 save 排在在途 save 完成后才发下一个 PUT；
// 排队到执行时刻才取最新 S（内存变更即时生效，中间态天然合并写入，不重放旧快照）。
// 链本身吞掉上一轮的失败（一次 PUT 失败不堵死后面的保存），错误只抛给当次调用者——与旧版调用方的 try/catch 契约一致。
let saveChain = Promise.resolve()
const save = () => {
  const p = saveChain.then(() => api('/api/state', S, 'PUT')
    .then(() => {
      stateETag = null // 保存成功即本地 ETag 失效（2026-12-04-01）：下次 GET 不带条件必 200 重新对齐——「PUT 后 GET 必 200」的客户端半边；失败不清（服务端没变，旧 ETag 仍准）
      cache.write({ state: S, jobs: J && J !== false ? J : cache.read()?.d?.jobs })
    }))
  saveChain = p.catch(() => {})
  return p
}
// 切回前台重复拉 jobs 的新鲜期（分钟）：距上次成功拉取不足这个数不再拉，省掉手机端每次回前台整份重下。
// 想调整频率只改这一个数；整页手动刷新不受此限制（启动路径总是拉）。
const JOBS_FRESH_MIN = 10
let jobsAt = 0 // 上次成功拉取 /api/jobs 的时间戳
const loadJobs = () => api('/api/jobs').then(j => {
  J = j
  jobsAt = Date.now()
  cache.write({ state: S, jobs: j })
}, () => { J = false })
// AI 一律中文回答：界面语言只管 UI 文案，不影响 AI 输出语言（英文界面 + 中文 AI 回答并存）。
// 指令追加在 system 末尾、优先级最高（要压过 prompt 正文里写死的语言要求）
const zhDirective = '\n\n（回答请全程使用中文。）'
// 对话默认 reasoning_effort low（快、基本不思考）；生成类调用第三参覆盖：{ max_tokens, temperature, reasoning_effort: 'high' }，由服务端透传 LLM
// chatFull/chat 拆两层（P2-2'）：入库类调用（tailor/intel）要拿 truncated 自己决定去留，聊天类只管显示内容
const chatFull = async (system, messages, opts = {}) =>
  api('/api/chat', { system: system + zhDirective, messages, reasoning_effort: 'low', ...opts }, 'POST', llmTimeout(opts.max_tokens))
const chat = async (system, messages, opts = {}) => {
  const r = await chatFull(system, messages, opts)
  if (r.truncated) toast(L('内容达到长度上限被截断了，建议重试或让它分段继续', 'Output hit the length limit and was truncated — retry or ask it to continue'))
  return r.content
}
// 2026-11-28 排查结论：glm-5.3 不带 reasoning_effort 时默认档思考会烧光 max_tokens 预算
// （2048 默认档实测 reasoning_tokens=2046/2048，正文只剩 `{"` → 解析必败）。
// askJSON 的活都是结构化抽取，low 档思考≈0、又快又稳（服务器侧实测两连过），与
// chat() 的默认 low 对齐；生成类参数 4096/0.4 与 B0 约定一致。
async function askJSON(system, user) {
  const r = await api('/api/chat', { system: system + zhDirective, messages: [{ role: 'user', content: user }], json: true, max_tokens: 4096, temperature: 0.4, reasoning_effort: 'low' }, 'POST', llmTimeout(4096))
  if (r.truncated) throw new Error(L('内容达到长度上限被截断了，建议重试或让它分段继续', 'Output hit the length limit and was truncated — retry or ask it to continue'))
  try { return JSON.parse(r.content.replace(/```json|```/g, '').trim()) } catch { throw new Error(L('AI 返回格式不对，再试一次', 'AI returned an unexpected format, try again')) }
}
const target = id => S.targets.find(t => t.id === id)
const title = t => `${t.company} · ${t.role}`

// 任务名（按 key 前缀）：拒绝提示里报清「哪个任务」在跑；第 2 期任务面板可直接复用 Map 里的 label
const busyLabel = key => ({
  deep: L('深度讲解', 'Deep dive'), ans: L('解答', 'Answer'), trans: L('译 EN', 'Translate'), drill: L('考我对话', 'Quiz chat'),
  gap: L('差距页任务', 'Gap-page task'), card: L('领域卡课程', 'Domain card'), explain: L('划词讲解', 'Explain'), note: L('笔记讲解', 'Note explanation'),
  t: L('岗位操作', 'Target operation'), analyze: L('差距分析', 'Gap analysis'), pdf: L('导入 PDF', 'Import PDF'), iv: L('模拟面试', 'Mock interview'),
}[String(key).split(':')[0]] || String(key))
// 拒绝原因（空串=放行）：同 key 在跑 → 说清是哪个任务；达并发上限 → 如实报数。不再静默吞
const lockWhy = key => {
  const d = busyM.get(key)
  if (d) return L(`「${d.label}」还在处理中，等它完成再试`, `"${d.label}" is still running — wait for it to finish`)
  if (busyM.size >= MAX_AI) return L(`已有 ${MAX_AI} 个 AI 任务在跑，等一个完成再发新的`, `${MAX_AI} AI tasks are already running — wait for one to finish before starting more`)
  return ''
}
// 轻提示：重复点击/达上限这类非致命反馈，不打断（区别于错误条）、也绝不静默吞。
// 第 3 期队列化（§4）：多条 300ms 串行鱼贯而出，后到覆盖改为排队；上限 3 条防堆积
let toastTimer = null
let toastQ = [], toastBusy = false
function toast(msg) {
  toastQ.push(msg)
  if (toastQ.length > 3) toastQ.splice(0, toastQ.length - 3)
  if (toastBusy) return
  const pump = () => {
    const m = toastQ.shift()
    if (m == null) { toastBusy = false; return }
    toastBusy = true
    let t = $('#toast')
    if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.appendChild(t) } // a11y 收尾（2026-12-25-01）：动态提示可感知；元素常驻只隐（.show 控可见），首条起即稳定 live 区
    t.textContent = m
    t.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { t?.classList?.remove('show'); setTimeout(pump, 300) }, 2600)
  }
  pump()
}
// 页内错误条（第 3 期 alert 收编）：同页错误不再砸脸 modal，固定条给原因、点掉或 6s 自消、route 换页即清
function pageErr(msg) {
  let t = $('#pageerr')
  if (!t) { t = document.createElement('div'); t.id = 'pageerr'; t.setAttribute('role', 'alert'); document.body.appendChild(t) } // a11y 收尾续（2026-12-26-03）：错误条=assertive 级——role=alert 隐式 aria-live=assertive+aria-atomic=true（错误要即时播报）；点掉/6s 自消/换页 remove 后下次重建同样带语义；与 12-25-01 toast/busylabel 的 polite 口径分工：polite=不打断提示，assertive=错误
  t.innerHTML = `<span>${esc(String(msg))}</span><button aria-label="${L('关闭', 'Close')}">✕</button>`
  t.onclick = () => t?.remove()
  t.classList.add('show')
  clearTimeout(pageErrTimer)
  pageErrTimer = setTimeout(() => t?.remove(), 6000)
}
let pageErrTimer = null
// 任务通知（第 2 期）：toast 的富兄弟——成功绿/失败红、可点（有跳转目标则点掉顺带跳 doneHash）、
// 自动消失（成功约 5 秒/失败 7 秒——错误要留点读的时间）+ 手点消失。与轻提示 #toast 分离互不抢道：
// 拒绝提示短促非交互，完成通知是「知道了」的入口。z 层 25：压 busybar(20)/面板(21)，仍让 pin 讲解(30)
let notifyTimer = null
let notifyQ = [], notifyBusy = false
function notify(kind, html, hash, ms) { // 第 3 期队列化（§4）：多条任务通知 300ms 串行；点击/超时后放下一条
  notifyQ.push({ kind, html, hash, ms })
  if (notifyQ.length > 3) notifyQ.splice(0, notifyQ.length - 3)
  if (notifyBusy) return
  const pump = () => {
    const n = notifyQ.shift()
    if (!n) { notifyBusy = false; return }
    notifyBusy = true
    let t = $('#notify')
    if (!t) { t = document.createElement('div'); t.id = 'notify'; document.body.appendChild(t) }
    // a11y 收尾续（2026-12-26-03）：按消息语义定 live 级——成功（ok）role=status+aria-live=polite（好消息不打断），失败（bad）role=alert+aria-live=assertive（含错误原因，即时播报）；元素常驻只隐（.show 控可见），每次显示先挂语义再填文，首条起即稳定 live 区
    t.setAttribute('role', n.kind === 'bad' ? 'alert' : 'status')
    t.setAttribute('aria-live', n.kind === 'bad' ? 'assertive' : 'polite')
    t.className = n.kind + (n.hash ? ' go' : '')
    t.innerHTML = n.html
    t.onclick = () => { clearTimeout(notifyTimer); t.classList.remove('show'); setTimeout(pump, 300) ; if (n.hash) location.hash = n.hash }
    t.classList.add('show')
    clearTimeout(notifyTimer)
    notifyTimer = setTimeout(() => { t?.classList?.remove('show'); setTimeout(pump, 300) }, n.ms || (n.kind === 'bad' ? 7000 : 5000))
  }
  pump()
}
// 通知文案（i18n）：成功「✅ 任务名完成 · 查看」（有跳转目标才带「查看」）；失败红条给原因（截 120 字防挤爆）
const notifyHTML = t => t.ok
  ? `✅ ${esc(t.label)}${L('完成', ' done')}${t.jump ? L(' · 查看', ' · View') : ''}`
  : `❌ ${esc(t.label)}${L('失败：', ' failed: ')}${esc(String(t.msg).slice(0, 120))}`
// busybar 聚合显示：1 个任务照旧「AI 思考中 + 秒数」；≥2 个「AI 任务 N 个」；秒数 = 最长在途任务已跑秒数。
// body.busy 只控可见性、不吞点击（CSS 本就不禁交互，现状保持）
// a11y 收尾（2026-12-25-01）：live 区口径=#busylabel（role=status+aria-live=polite，index.html 静态挂）——
// 刻意不落整条 #busybar：busysec 每秒走字，整条做 live 区读屏会逐秒刷播；空闲清空 label 让 0→1 是
// 「空→文案」真变化（live 区可见时文本突变才播报），起/止/任务数变化/切语言全部走同一条真变化路径
function renderBusy() {
  busy = busyM.size > 0 // 兼容镜像同步
  document.body.classList.toggle('busy', busy)
  const bl = $('#busylabel')
  if (bl) bl.textContent = busyM.size ? (busyM.size > 1 ? L(`AI 任务 ${busyM.size} 个`, `${busyM.size} AI tasks`) : L('AI 思考中', 'AI thinking')) : ''
  clearInterval(busyTick); busyTick = null
  if (busyM.size) busyTick = setInterval(() => {
    const el = $('#busysec')
    if (el && busyM.size) el.textContent = Math.round((Date.now() - Math.min(...[...busyM.values()].map(x => x.t0))) / 1000) + ' s'
    if (panelOpen) renderPanel() // 面板开着：每秒重画一次（在途行各自计时；行内无输入态，整段重建零副作用）
  }, 1000)
  if (!busyM.size) panelOpen = false // 任务清空 busybar 隐藏，面板跟着收
  renderPanel()
}
// 轻任务面板（第 2 期，内存级）：busybar 点击展开——在途列表（各自计时）+ 最近完成 3 条。
// 纯展示：不碰 state、不碰 server；刷新即丢可接受（结果本体已随 save 落库，回看走各内容页/历史页）。
// 受理布尔消费（第 1 期留观 2 销账）：面板生命周期只登记 withBusy 受理成功（true）的任务——
// 被拒调用（false）零痕迹，返回值契约自此成为面板的正确性依赖
function togglePanel() { panelOpen = !panelOpen; renderPanel() }
function renderPanel() {
  const p = $('#busypanel')
  if (!panelOpen) { p?.remove(); return }
  const runs = [...busyM.values()].map(d =>
    `<div class="prow"><span class="spin"></span>${esc(d.label)}<b>${Math.round((Date.now() - d.t0) / 1000)} s</b></div>`).join('')
  const done = busyDone.slice(-3).map(t =>
    `<div class="prow ${t.ok ? 'ok' : 'bad'}">${t.ok ? '✅' : '❌'} ${esc(t.label)}<b>${esc(t.ok ? Math.round(t.ms / 1000) + ' s' : String(t.msg).slice(0, 60))}</b></div>`).join('')
  const el = p || (n => (n.id = 'busypanel', document.body.appendChild(n), n))(document.createElement('div'))
  el.innerHTML = `<div class=phead>${L('AI 任务', 'AI tasks')}</div>
${runs ? `<div class=psec>${L('在跑', 'Running')}</div>${runs}` : ''}
${done ? `<div class=psec>${L('最近完成', 'Recent')}</div>${done}` : ''}`
  placePanel(el)
}
// ---------- busybar 拖动（2026-12-01-06，殿下痛点：固定底部挡导航栏）----------
// 默认位让出 tabbar（CSS bottom 70px）；拖走后记 localStorage、刷新保持；每次应用都按当前视口钳回。
// 拖动基建复用讲解区 bindSheetDrag 一套：Pointer Events + setPointerCapture（缺失退 window）+ AbortController 收尾。
// 与「点击开面板」共存：按下后位移 >BUSY_DRAG_PX 才判拖动（拖动期间不开合面板）；没拖过 pointerup 当点击
const BUSY_DRAG_PX = 6
const busyKey = 'mianba.busypos' // {l,t}（px，左上角）；无记录=CSS 默认位
let busyPos = null
function loadBusyPos() { // 启动/测试用：读持久位置（坏记录当没有）
  try { const p = JSON.parse(localStorage.getItem(busyKey) || 'null'); busyPos = (p && Number.isFinite(p.l) && Number.isFinite(p.t)) ? p : null } catch { busyPos = null }
  applyBusyPos()
}
function applyBusyPos() { // 应用位置并现钳（视口可能已变小）；写回 busyPos 让钳后值成为新基准。null=回 CSS 默认
  const bar = $('#busybar'); if (!bar) return
  if (!busyPos) { bar.style.left = bar.style.top = bar.style.right = bar.style.bottom = bar.style.transform = ''; return }
  const w = bar.offsetWidth || 160, h = bar.offsetHeight || 42
  const l = Math.round(Math.min(Math.max(4, busyPos.l), Math.max(4, innerWidth - w - 4)))
  const t = Math.round(Math.min(Math.max(4, busyPos.t), Math.max(4, innerHeight - 24))) // 顶上至少留 24px 抓手（同 sheet 钳法）
  busyPos = { l, t }
  bar.style.left = l + 'px'; bar.style.top = t + 'px'; bar.style.right = 'auto'; bar.style.bottom = 'auto'; bar.style.transform = 'none'
}
const setBusyPos = (l, t) => { busyPos = { l, t }; applyBusyPos() }
const saveBusyPos = () => { try { localStorage.setItem(busyKey, JSON.stringify(busyPos)) } catch { /* 装满就算了 */ } }
function bindBusyDrag() {
  const bar = $('#busybar')
  if (!bar || bar.__dragBound) return
  bar.__dragBound = true
  bar.addEventListener('pointerdown', e => {
    if (e.target?.closest?.('button') || (e.button != null && e.button > 0)) return // 按钮上的按下留给点击
    const r = bar.getBoundingClientRect() // 从当前视觉位置接管（默认位的 transform 已含在 rect 里，拖起不跳）
    let dragged = false
    const sx = e.clientX || 0, sy = e.clientY || 0
    let carrier = bar
    if (typeof bar.setPointerCapture === 'function') { try { bar.setPointerCapture(e.pointerId) } catch { carrier = window } }
    else carrier = window
    const ctl = new AbortController()
    const mv = ev => {
      const dx = (ev.clientX || 0) - sx, dy = (ev.clientY || 0) - sy
      if (!dragged && Math.hypot(dx, dy) <= BUSY_DRAG_PX) return // 阈值内不动：点按/手抖都算点击
      dragged = true
      bar.style.transition = 'none'
      setBusyPos(r.left + dx, r.top + dy)
      if (panelOpen) renderPanel() // 面板开着：锚点实时跟随
    }
    const up = () => {
      ctl.abort(); bar.style.transition = ''
      if (dragged) saveBusyPos() // 拖完才落盘（移动中不写）
      else togglePanel() // 没拖过=点击：开合面板（HTML onclick 已移除，统一从 pointer 走）
    }
    carrier.addEventListener('pointermove', mv, { signal: ctl.signal })
    carrier.addEventListener('pointerup', up, { signal: ctl.signal })
    carrier.addEventListener('pointercancel', up, { signal: ctl.signal })
    if (carrier === bar) bar.addEventListener('lostpointercapture', up, { signal: ctl.signal })
  })
}
// 面板锚点跟随：默认位走 CSS（居中、bar 上方）；拖动位按 bar 矩形现算——上方放得下就上弹，
// 放不下（bar 贴顶）转下弹；左右也钳进视口
function placePanel(el) {
  if (!busyPos) { el.style.left = el.style.top = el.style.bottom = el.style.transform = ''; return }
  const r = $('#busybar')?.getBoundingClientRect?.() || { left: (innerWidth - 160) / 2, top: innerHeight - 120, bottom: innerHeight - 78 }
  const pw = el.offsetWidth || 250, ph = el.offsetHeight || 200
  el.style.left = Math.round(Math.min(Math.max(4, r.left), Math.max(4, innerWidth - pw - 4))) + 'px'
  el.style.transform = 'none'
  if (r.top > ph + 12) { el.style.top = ''; el.style.bottom = Math.round(innerHeight - r.top + 8) + 'px' } // 上弹：面板底=bar 顶-8
  else { el.style.bottom = ''; el.style.top = Math.round(Math.min(r.bottom + 8, Math.max(4, innerHeight - ph - 4))) + 'px' } // 下弹：面板顶=bar 底+8
}
// withBusy(key, fn, meta)（第 1 期锁 + 第 2 期通知）：锁语义照旧——同 key 拒绝不排队、异 key 并行、上限 3。
// meta = {doneHash}：「查看」跳转目标，缺省=发起页；iv 传 null 关跳转（离开面试页再回去会整场重置，
// 跳转反而毁数据——类 4 语义第 3 期定）；analyze/genDomainFromTarget 在 fn 内把 doneHash 指向新建的结果页。
// 完成时比对发起 hash：同页不打扰（就地落地/route 已由各调用方照旧处理）；异页弹通知——成功可点「查看」
// 跳 doneHash，失败红条替代砸脸 alert（同页失败维持既有 alert 路径）。返回受理布尔（面板据此登记生命周期）
async function withBusy(key, fn, meta) {
  const why = lockWhy(key)
  if (why) { toast(why); return false }
  const from = location.hash || '#/' // 发起页：完成时同/异页判定基准（离开又回来算同页——落地看得见）
  const label = busyLabel(key)
  const t0 = Date.now()
  // 同/异页判定（第 2 期）：当前在发起页或结果页都算「看得到落地」——analyze/genDomainFromTarget
  // 的照旧落地就是 fn 末尾自己导航到结果页，那不是「用户离开」，不该再弹通知
  const here = () => { const h = location.hash || '#/'; const j = meta?.doneHash === undefined ? from : (meta.doneHash || ''); return h === from || (!!j && h === j) }
  busyM.set(key, { t0, label })
  renderBusy()
  let err = null
  try { await fn() } catch (e) {
    err = e
    if (here()) pageErr(e.message) // 同页失败：页内错误条（第 3 期收编，原 alert 语义）
  } finally {
    busyM.delete(key); renderBusy()
    taskDone({ label, ok: !err, msg: err ? String(err.message || err) : '', ms: Date.now() - t0, from, here: here(),
      jump: meta?.doneHash === undefined ? from : (meta.doneHash || '') }) // doneHash 完成时现读：fn 内可改向
  }
  return true
}
// 完成销账：面板「最近完成 3 条」+ 异页通知；同页（发起页或结果页）静默——不打扰是本期主诉
function taskDone(t) {
  busyDone.push(t)
  if (busyDone.length > 3) busyDone.splice(0, busyDone.length - 3)
  renderPanel()
  if (t.here) return
  notify(t.ok ? 'ok' : 'bad', notifyHTML(t), t.jump)
}
// 当前是否停在某页（含子路径）：完成时补重画只刷自己那页，别把用户正看着的别页重画掉（滚动/表单会丢）
const onPage = p => { const h = location.hash || '#/'; return h === p || h.startsWith(p + '/') }
// 纯保存轻包装（16 处无 LLM 操作退出锁体系）：不进锁表、不计数、不限并——AI 任务跑着也能记投递/存简历/删笔记；
// 只保留错误提示（原 withBusy 的 catch 语义）。saveN 供回前台盲拉守卫（见 visibilitychange）
async function withSave(fn) {
  saveN++
  try { await fn() } catch (e) { pageErr(e.message) } finally { saveN-- }
}

// ---------- 按需翻译：对话消息与划词讲解的「译 EN」，译文存记录的 en 字段随 state 持久化 ----------
// 翻译按钮就地把自身替换成英文区，不整页重画（不打断输入框草稿和滚动位置）；已译（en 非空白）不再调 LLM
// #10：LLM 空串/纯空白不算已译——当失败处理，按钮可重点，不落空英文区
const hasEn = rec => rec?.en != null && String(rec.en).trim() !== ''
async function translateRec(btn, rec, loc) { // loc：调用点定位串（g:/d:/iv:/s:/e: 前缀），作 trans 锁 key——同一条消息只译一次
  if (!rec || hasEn(rec)) return
  withBusy('trans:' + loc, async () => {
    btn.disabled = true
    btn.textContent = L('译 EN…', 'Translating…')
    try {
      // 翻译要输出英文，绕开 chat() 的恒定中文指令，单独直调；reasoning_effort low 同 askJSON：不带 effort 时默认档思考会吃光 max_tokens 导致译文截断（2026-11-28 排查）。
      // translate:true（2026-12-18-01）服务端跳过书籍卡注入：纯翻译指令与 DIRECTIVE 冲突，译文也不该带「——《书名》·章节」出处行
      const r = await api('/api/chat', { system: P.trans, messages: [{ role: 'user', content: rec.explain ?? rec.content }], reasoning_effort: 'low', translate: true }, 'POST', llmTimeout())
      // 截断的半截译文不入库：en 保持 null，finally 走「恢复按钮可重点」路径（-03 逻辑不动），错误文案与 askJSON 截断分支对齐
      if (r.truncated) throw new Error(L('内容达到长度上限被截断了，建议重试或让它分段继续', 'Output hit the length limit and was truncated — retry or ask it to continue'))
      // #10：空译文同样不入库，按失败处理可重点
      if (!String(r.content ?? '').trim()) throw new Error(L('AI 返回了空译文，再试一次', 'AI returned an empty translation, try again'))
      rec.en = r.content
      // #7：译文生成了但 save 失败——如实告知只在内存里，别让用户以为已持久化；译文照常显示，网络稳定后重点一次即入库
      try { await save() } catch (e) {
        pageErr(L('译文已生成但保存失败——目前只在本页内存里，刷新后会丢，稳定后重新点译即可入库：', 'Translation generated but the save failed — it lives only in this page\'s memory and will be lost on refresh; tap Translate again once stable to persist it: ') + e.message)
      }
      btn.outerHTML = `<div class="md tren">${md(rec.en)}</div>`
    } finally {
      // LLM 调用失败（含截断/空译文）：en 仍为空，恢复按钮可再点。
      // save 失败路径：en 已有值就就地补上英文区（与切页重画所见一致，也避免恢复出一个点了没反应的按钮——
      // 顶部 hasEn 守卫会拦住重译）；save 成功时按钮已被 outerHTML 替换脱离 DOM（isConnected=false），无事可做。
      if (btn.isConnected) {
        if (!hasEn(rec)) { btn.disabled = false; btn.textContent = L('译 EN', 'Translate to EN') }
        else btn.outerHTML = transHTML(rec)
      }
    }
  }, { doneHash: String(loc || '').startsWith('iv:') ? null : (location.hash || '#/') }) // 译文挂 rec.en 随 state 持久化：异页完成通知跳回该消息所在页即见。iv 定位串例外传 null（返工 2026-12-01-05）：跳回 #/i/<tid> 会 startInterview 整场重置、译文不可见——同 iv/sendAnswer「只报完成不引跳」；译文随会话丢失属第 3 期语义
}
// 各页按钮的数据定位：点击时从 S 现取（切页/重载后仍指向最新对象）；第三参 = trans 锁的调用点 key
const trGapMsg = (btn, i) => { const c = curGap(); return translateRec(btn, c.g?.chat?.[i], `g:${c.tid}:${c.gi}:${i}`) }
const trDrillMsg = (btn, id, i) => translateRec(btn, domOf(id)?.chat?.[i], `d:${id}:${i}`)
const trIvMsg = (btn, i) => translateRec(btn, iv?.messages?.[i], `iv:${i}`)
const trSessionMsg = (btn, tid, sid, i) => translateRec(btn, target(tid)?.sessions?.find(s => s.id === sid)?.messages?.[i], `s:${tid}:${sid}:${i}`)
const trExplain = (btn, id) => translateRec(btn, (S.explains || []).find(e => e.id === id), `e:${id}`)
// 未译给按钮（stopPropagation：别触发消息气泡上的朗读），已译给中文下方的英文区
const transHTML = (rec, onclick) => hasEn(rec)
  ? `<div class="md tren">${md(rec.en)}</div>`
  : `<button class="chip" onclick="event.stopPropagation();${onclick}">${L('译 EN', 'Translate to EN')}</button>`

// ---------- 考我消息动作：复制 markdown 源码 / 生成参考答案 ----------
// 复制：clipboard 优先（用户手势内同步发起），拒绝或缺失退 execCommand 临时 textarea
// （只读防 iOS 弹键盘、移出视野防滚动跳变，用后即移），双败提示手动长按复制；
// 成功就地反馈「已复制」短暂展示后复原（同 translateRec 不整页重画）
async function copyText(btn, text) {
  let ok = false
  try { if (navigator.clipboard?.writeText) ok = await navigator.clipboard.writeText(text).then(() => true, () => false) } catch (e) {}
  if (!ok) {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.cssText = 'position:fixed;top:0;left:-9999px'
      document.body.appendChild(ta)
      ta.select()
      ta.setSelectionRange?.(0, String(text).length)
      ok = document.execCommand('copy')
      ta.remove()
    } catch (e) {}
  }
  if (ok) {
    btn.textContent = L('已复制', 'Copied')
    setTimeout(() => { if (btn.isConnected) btn.textContent = L('复制', 'Copy') }, 1200)
  } else pageErr(L('自动复制失败，请长按消息文字手动复制', 'Automatic copy failed — long-press the message text to copy manually'))
}
// 数据定位同 trDrillMsg：点击时从 S 现取，切页/重载后仍指向最新消息
const copyDrill = (btn, id, i) => { const m = domOf(id)?.chat?.[i]; if (m) copyText(btn, m.content) }
// 参考答案挂 m.answer 持久化（m.en 同法零迁移），折叠展示；绝不入 d.chat——
// 会污染 P.drill 的面试官上下文，且作为独立消息会被追问链当作用户已看过的事实
const hasAns = m => m?.answer != null && String(m.answer).trim() !== ''
const ansFold = m => `<details class=ansblk><summary>${L('参考答案', 'Reference answer')}</summary><div class="md">${md(m.answer)}</div></details>`
// UI 第 2 期气泡工具行（§3-12）的「解答」位（原 ansHTML 自 2 期起无调用方，删）：未解答给 .ml 轻按钮（与译EN/复制同 32px 行），已解答给折叠块（渲染在内容区，由模板分别安放）
const ansToolHTML = (m, id, i) => hasAns(m) ? '' : `<button class="ml" onclick="event.stopPropagation();answerDrill(this, '${id}', ${i})">${L('解答', 'Answer')}</button>`
// 解答骨架同 translateRec：withBusy / 禁用变「解答中…」/ 成功就地换折叠 / 失败 finally 恢复可重点。
// 生成档硬标准 24576/0.4/high（考我默认档 2048 必截断）；截断/空解答不入库；save 失败按 #7 惯例告知仅内存
async function answerDrill(btn, id, i) {
  const d = domOf(id), m = d?.chat?.[i]
  if (!m || hasAns(m)) return
  withBusy(`ans:${id}:${i}`, async () => {
    btn.disabled = true
    btn.textContent = L('解答中…', 'Answering…')
    try {
      const r = await chatFull(P.answer(d, await codeBlock(d.name)), d.chat.slice(0, i + 1), { max_tokens: 24576, temperature: 0.4, reasoning_effort: 'high' })
      if (r.truncated) throw new Error(L('内容达到长度上限被截断了，建议重试或让它分段继续', 'Output hit the length limit and was truncated — retry or ask it to continue'))
      if (!String(r.content ?? '').trim()) throw new Error(L('AI 返回了空解答，再试一次', 'AI returned an empty answer, try again'))
      m.answer = r.content
      try { await save() } catch (e) {
        pageErr(L('解答已生成但保存失败——目前只在本页内存里，刷新后会丢，稳定后重新点解答即可入库：', 'The answer was generated but the save failed — it lives only in this page\'s memory and will be lost on refresh; tap Answer again once stable to persist it: ') + e.message)
      }
      btn.outerHTML = ansFold(m)
    } finally {
      // LLM 失败（含截断/空解答）：answer 仍空恢复按钮可重点；save 失败已入内存：就地补折叠
      // （成功路径按钮已被 outerHTML 替换脱离 DOM，isConnected=false 无事可做——同 translateRec finally 双分支）
      if (btn.isConnected) {
        if (!hasAns(m)) { btn.disabled = false; btn.textContent = L('解答', 'Answer') }
        else btn.outerHTML = ansFold(m)
      }
    }
  }, { doneHash: '#/d/' + id }) // 参考答案挂 m.answer：异页完成通知跳回领域页对话流即见
}

// ---------- Prompts ----------
// 项目档案：从公司机器的会话历史和仓库提取的「事实卡」，AI 回答只允许引用这里的真实细节
const projectsBlock = () => S.projects?.length
  ? `\n\n<项目档案（候选人的真实项目细节，回答时优先引用，档案里没有的数字不要编造）>\n${S.projects.map(p => `【${p.name}】\n${p.facts}`).join('\n\n')}\n</项目档案>`
  : ''

// ---------- 代码档案（codemap digest）：结构化摘要按需组装，只进 prompt，不进 state 不进 localStorage ----------
// 隐私层 A：digest 只有服务职责/类清单/枚举名/DDL 摘编，无代码原文；服务器静态目录经
// /api/codemap 只读路由下发。懒加载 + 内存缓存（cm）；fetch 失败 / 无 codemap / 开关关闭
// 一律静默返回空串——「考我」离线行为与接入前完全一致（等同现状不炸）。
const cmOn = () => (localStorage.getItem('mianba.codemap') ?? 'on') === 'on' // 「结合真实系统出题」开关，默认开
const setCm = on => { localStorage.setItem('mianba.codemap', on ? 'on' : 'off'); route() }
let cm = null // null=未加载（下次调用再试）；加载成功后 { map, suites, mani, commit(兼容镜像), cards }
let CM_BUDGET = 8000 // codeBlock 总输出硬上限（字符）：套件卡 ≤1.2K×1-2 + 服务卡各 ≤1.2K×4 常态 ≤6.5K，这是兜底闸
const cmText = (p, timeout = 30_000) => { // md 是纯文本不走 api()（它只解析 JSON）；超时防护同式
  const sig = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(timeout) : undefined
  return fetch('/api/codemap/' + p, sig ? { signal: sig } : {}).then(r => { if (!r.ok) throw new Error(`codemap ${p} ${r.status}`); return r.text() })
}
// 多套件（2026-12-01-08，单 07 并入 partner 后的前端支持）：
// - suiteCardOf：power 沿用旧文件名 suite-card.md（兼容既有部署）；其余套件 suite-card-<name>.md（partner → suite-card-partner.md）
// - suiteOf：domain-map 条目的套件归属；老 digest 无 suite 字段一律 power（07 并入前的唯一套件）
const suiteCardOf = s => s === 'power' ? 'suite-card.md' : `suite-card-${s}.md`
const suiteOf = v => v?.suite || 'power'
const cmLoad = async () => {
  if (cm) return cm
  const [map, mani] = await Promise.all([
    api('/api/codemap/domain-map.json'),
    api('/api/codemap/codemanifest.json'),
  ])
  // 套件登记：manifest.suites 逐套件（各带 commit/时间）；老单套件 manifest 无此键 → 回退 suite_commit 的 power。
  // 套件卡随登记并行取：单卡 404（老部署无 partner 卡）给空串，注入时自然跳过——不炸整段
  const suites = Object.entries(mani?.suites || { power: { commit: mani?.suite_commit } })
    .map(([name, v]) => ({ name, commit: String(v?.commit || ''), at: v?.generated_at || '', card: '' }))
  await Promise.all(suites.map(async s => { s.card = await cmText(suiteCardOf(s.name)).catch(() => '') }))
  cm = { map: (map && map.services) || {}, suites, mani: mani || {}, commit: String(mani?.suite_commit || ''), cards: {} }
  return cm
}
// 领域名 → 服务卡：关键词与领域名互为包含（各≥2 字）算一次命中；按命中数排序取前 4（card 为 null 的排除项跳过）
const cmMatch = name => Object.entries(cm.map)
  .map(([svc, v]) => ({ svc, v, hits: (v?.keywords || []).filter(k => k.length >= 2 && (name.includes(k) || k.includes(name))).length }))
  .filter(x => x.hits > 0 && x.v?.card)
  .sort((a, b) => b.hits - a.hits || a.svc.localeCompare(b.svc))
  .slice(0, 4)
const cmClip = (s, n) => String(s).length > n ? String(s).slice(0, n) + '…（截断）' : String(s)
// codeBlock(domainName)：仿 projectsBlock 的素材段。套件卡按命中卡归属选择注入（2026-12-01-08 修
// 隐性缺陷：旧版恒取 merged suite-card 前 1500 字=power 节，partner 节永远注不进）——
// 命中卡全部同套件→只注该套件卡节选 ≤1.2K；跨套件或零命中→各套件卡 ≤0.8K；命中服务卡 2-4 张（各 ≤1.2K，
// 非 power 卡标题带套件名）；来源标注逐套件 commit 短哈希；总输出超 CM_BUDGET（8000 不变）截断并标注
const codeBlock = async name => {
  if (!cmOn()) return ''
  try {
    await cmLoad()
    const hits = cmMatch(String(name || ''))
    const one = hits.length === 1 || (hits.length > 1 && hits.every(x => suiteOf(x.v) === suiteOf(hits[0].v))) // 命中卡全同套件
    const want = one ? cm.suites.filter(s => s.name === suiteOf(hits[0].v)) : cm.suites
    const parts = [`<项目代码档案（结构化摘要，${cm.suites.map(s => `${s.name} ${s.commit.slice(0, 8) || '?'}`).join(' · ')}）>`]
    for (const s of want) if (s.card) parts.push(`## 套件技术栈与约束（${s.name} 节选）\n${cmClip(s.card, one ? 1200 : 800)}`)
    for (const { svc, v } of hits) {
      if (!cm.cards[svc]) cm.cards[svc] = await cmText(v.card).catch(() => '') // 单卡拉不到：跳过这张，不炸整段
      if (cm.cards[svc]) parts.push(`## 服务卡：${svc}（${v.module}${suiteOf(v) === 'power' ? '' : ' · ' + suiteOf(v)}）\n${cmClip(cm.cards[svc], 1200)}`)
    }
    let text = parts.join('\n\n') + '\n</项目代码档案>'
    if (text.length > CM_BUDGET) text = text.slice(0, CM_BUDGET) + `\n…（已达 ${CM_BUDGET} 字符预算上限，截断）\n</项目代码档案>`
    return '\n\n' + text
  } catch (e) { return '' } // 离线 / 无 codemap / 中途断网：静默降级为空段
}
const P = {
  material: t => `<候选人简历>\n${S.resume}\n</候选人简历>\n\n<岗位JD>\n${t.jd}\n</岗位JD>\n${projectsBlock()}`,
  gaps: `你是资深技术面试官。对照 JD 和候选人简历，拆出 JD 的 5-10 条核心要求，逐条判断简历能否证明。
输出严格 JSON：{"gaps":[{"requirement":"JD 要求","evidence":"简历中能证明它的具体经历，没有就空字符串","strength":"strong|weak|none","probe":"面试官针对这一条最可能的追问，一句话"}],"domains":"这个岗位涉及的业务领域，每行一个，共 3-6 个，如：支付结算、订单履约、身份权限、库存调度、风控、数据同步、营销优惠。只写领域名"}
只依据简历原文判断，不要替候选人脑补经历。`,
  tailor: `你是简历顾问。用户会给出<候选人简历>和<岗位JD>，请按 JD 改写这份简历：可以调整顺序、改措辞、突出和 JD 相关的经历、删掉无关内容。
绝对不能新增简历里没有的事实、数字、技术栈或经历。
输出纯文本：先给改写后的完整简历，再用「## 改动说明」逐条列出改了什么、为什么。`,
  intel: t => `下面是网上关于「${title(t)}」的面经原文，可能有多篇。提炼要点：面试轮次和流程、高频题目、面试官风格、踩坑提醒。
中文条目式，不超过 300 字。只写原文里有的内容。`,
  interviewer: t => `你是${t.company}的${t.role}岗位面试官，正在进行技术面试。中文口语化，每次只问一个问题，1-3 句话。
重点针对简历中证明力弱或缺失的点深挖，同一个点追问 2-3 层（为什么这么做、数据量级、遇到的问题、重来会怎么做），候选人答透了就换下一个点。不要给答案，不要点评，不要出戏。

${P.material(t)}

## 重点追问清单
${t.gaps.filter(g => g.strength !== 'strong').map(g => `- ${g.requirement}：${g.probe}${g.study ? '（候选人准备过这条，往深处验证真实掌握程度）' : ''}`).join('\n')}

## 面经情报
${t.intel || '无'}`,
  review: t => `你是面试复盘教练。下面是一场模拟面试记录和面试官的追问清单。输出严格 JSON，格式为 {"verdict":"...","weak":"...","better":"...","missed":"..."}，
四个字段都是字符串，多条内容在字符串内用换行分隔，不要用数组：
verdict：如果是真实面试能否通过、为什么（2-3 句）；
weak：回答最薄弱的 2-4 处，指出问题所在；
better：针对这几处给出更好的回答思路或示例；
missed：追问清单里这场面试真正被问到、且候选人没答好或没答到的条目，每行照抄一条清单里的要求原文；没问到的和答好了的都不要列；都答好了就空字符串。

## 追问清单
${t.gaps.filter(g => g.strength !== 'strong').map(g => `- ${g.requirement}`).join('\n')}`,
  study: `你是资深技术面试辅导老师。用户会给出简历、JD、JD 中的一条要求，以及面试官针对这条要求的追问。帮候选人准备这道追问。
输出严格 JSON，格式为 {"concepts":[{"name":"概念名","explain":"解释"}],"approach":"回答思路"}：
concepts：4-6 个回答这道追问必须讲清楚的相关领域概念，explain 用 3-5 句话说清是什么、面试常考什么，并含一个常见误区；
approach 是字符串，多条内容在字符串内用换行分隔，不要用数组：先给回答结构（先说什么后说什么），再指出简历里哪段真实经历可以拿来举例，最后给出深挖链：面试官顺着这个思路最可能的 2-3 层追问；简历里没有的不要编造，改为建议如何诚实回答并展示补齐思路。`,
  tutor: (t, g) => `你是资深技术面试辅导老师，正在陪候选人准备下面这条岗位要求。中文回答，结构清楚、简洁，可以用列表和短代码，关键结论尽量带量级数字。
要在手机上读：标题不超过两级、段落短。解释概念时讲清原理、面试常见追问和易错点；给回答思路或示例时，案例优先用简历里的真实经历，引用业界公开方案时点名来源，不得编造数字；候选人自己作答时，直接指出问题并给出改进版。

${P.material(t)}

## 当前要求
${g.requirement}
简历证据：${g.evidence || '无'}
面试官追问：${g.probe}`,
  outlineGen: `你是技术学习路径设计师。为指定业务领域设计一门「面试深学课程」的学习地图。输出严格 JSON：{"sections":[{"t":"节标题"}]}，不要数组套数组。
固定框架、共 12-15 节，节标题里带上具体对象：
- 1 节领域全貌（业务流程、参与角色、核心概念一览）
- 3-5 节核心实体深读，每节一个实体，标题形如「实体深读：账变流水」
- 2-4 节主流方案深读，每节一个方案并点名（如「方案深读：支付宝账务体系」「方案深读：复式记账/Beancount 模型」「方案深读：美团结算中心」）
- 2-3 节关键难题专题，标题形如「难题专题：幂等与去重」
- 1 节横向对比与选型决策树
标题不超过 20 字，不要编号（程序会加）`,
  sectionGen: `你是资深架构师和面试辅导，为候选人写领域课程的其中一节。纯 markdown、2500-3500 字，信息密度优先：论断尽量带数字（量级）、真实系统名或配置/伪代码级细节；禁止"合理设计""综合考虑"这类空话。由浅入深，按节的类型组织：
- 实体深读：是什么、职责边界、生命周期与状态、与其他实体/模块的关系、设计陷阱（每个陷阱配反例三行式：错误做法、后果、正确做法）
- 方案深读：这家方案的架构分层拆解（每层职责与关键技术）、为什么这么设计（业务约束与取舍，说清"不这样设计会怎样"）、关键数字（量级）、适用与不适用场景、可借鉴点
- 难题专题：问题本质、主流解法对比（表格：解法/代价/适用规模）、工程落地细节（至少一段伪代码或配置级示例）、常见错误与排查思路
- 全貌/对比节：对比用表格；对比节给按业务约束选型的决策树（文字版，每个分支带判断条件）

写作规则：
- 每节至少 1 个带数字的业界案例（点名公司/系统，只用公开分享过的事实）和 1 个反例或坑
- 候选人项目档案有相关实践时，用引用块标注「↩ 你项目的实践：<对照说明>」；档案里没有的不标
- 节内小节用 ### 与 #### 标题，不要用 # 或 ##（页面会统一分节）
- 正文中把 3-6 个最关键概念用 [[概念名]] 标注（各只标第一次出现）
- 需要展开但不打断主线的细节（长案例、完整对比表、排查记录），放进以「\`\`\`case 标题」开头、「\`\`\`」结尾的折叠块里，每块 5-15 行

结尾固定两段：「## 理解检查」（2 道题，题干带场景与量级，不要答案）、分隔线、「### 参考答案要点」（每题 3-5 行要点，含关键数字或判断条件）。`,
  domainGen: `你是资深架构师和面试辅导，为候选人写「领域建模知识卡」。纯 markdown，整体 1800-2400 字，信息密度优先：每个论断尽量带量级数字、真实系统名或具体机制，禁止"合理设计""综合考虑"这类空话。固定六段，标题一字不差：

## 一分钟全貌
这个领域解决什么业务问题，钱/货/数据怎么流动，参与角色与上下游系统，3-5 行讲清主链路。

## 核心概念与实体关系
主要实体与关键字段、聚合或模块划分、关键状态机或账务口径；至少给一个实体生命周期示例（状态 A 到 B 的触发条件与副作用）。

## 建模套路与取舍
该领域 2-3 种通用设计方案；每种写清：适用前提、代价、什么规模下会撑不住。候选人项目档案里有真实实践的必须标注「↩ 你项目的实践：<对应做法>」，档案里没有的不标。

## 业界主流方案
2-3 家，点名公司/开源项目/云产品。每家 3-5 行：架构要点、至少一个关键数字（TPS、数据量、延迟、成本任一，公开分享过的写具体值，记不清就写"量级：约 X"）、与上面套路的差异一句带过。只用公开事实，不编造数字。

## 高频翻车点与反例
4-6 条，每条三行式：翻车现象一行、根因一行、防法一行；覆盖该领域真实高频风险（幂等、并发、对账、越权等与本领域相关者）。

## 面试常见建模题
5 道，每行以「- 」开头，一行一道；每道题干必须带业务场景 + 至少一个量级或约束（例："日订单 500 万、T+1 对账，怎么设计对账系统？"），不要只写名词式题目。`,
  drill: (d, code = '') => `你是资深架构师面试官，考察候选人「${d.name}」领域的系统建模能力。中文。

出题：参考下面的知识卡出题（不要与对话里出过的重复），题干必须是一段真实感的业务场景：业务背景 1-2 句 + 明确量级（用户量/日单量/数据量/延迟要求至少一项）+ 2-3 个约束条件 + 一句"你会怎么设计"。下方有<项目代码档案>时题干背景可「以真实系统为背景」，数字必须取自代码档案或显式标注假设。
追问：候选人给方案后，挑其方案最薄弱处追问 2-3 层，维度从这些里选：容量估算是否算过、幂等与重复、一致性口径、失败与补偿、扩展性与单点、成本；追问要具体到数字或边界条件（如"对账延迟 1 小时会出现什么"），不要泛泛问"怎么保证一致性"。有<项目代码档案>时用档案里的真实边界追问（真实表结构下的索引/锁、真实状态机的并发窗口、真实量级容量推算）。
点评：追问完后点评，按批判性四步走：
1) 现状还原：一句话说清现状设计与业务/历史约束；识别「约束内的合理妥协」（如 JDK 1.8 是授权边界而非技术债、BST 老服务不引公共包是历史分野）——这类不得判为不合理，不得建议「升级解决」
2) 不合理指认：从事故风险/性能/一致性/可维护性四维指认真不合理处，每处引用档案中的具体事实作证据，不许空泛
3) 优化建议：每处给「业界谁这么做+迁移路径+代价」三件套，禁止无代价的空建议
4) 面试话术：30 秒口述版+匿名化表述（说「我参与的一个充电租赁系统」，不报内部服务名/表名）
每次只提一个问题，不要自己给答案；候选人明显卡住时可给一次提示。

<领域知识卡>
${d.facts || '（还没有知识卡内容）'}
</领域知识卡>${projectsBlock()}${code}`,
  answer: (d, code = '') => `你是资深架构师，为候选人写「${d.name}」领域建模题的参考答案。中文。

对话记录里最近讨论的是一道系统建模题及候选人的作答与追问。针对最近讨论的那道题写一份参考答案（不是逐条点评或回复对话）：
- 一句话点题：这道题在考什么、面试官想听到什么
- 方案骨架：总体架构、核心模块与主链路流程，一步步说清
- 关键量级估算：按题干给的数字算容量/存储/带宽/延迟，展示推算过程
- 取舍与业界参照：主要设计决策的备选项与代价，点名业界公开方案（只用公开事实，不编造数字）
- 候选人项目档案有相关实践时可以引用，引用时标注「候选人实践：<对照说明>」；档案里没有的不标、不编造
有<项目代码档案>时，以上各段引用代码档案里的具体事实补强数字，档案里没有的数字不要编造。
固定以「## 现状批判与优化」一段收尾：对照<项目代码档案>指出该真实系统的非最优处（先识别约束内的合理妥协——授权边界、历史分野不算技术债），逐处给优化建议，并给「面试官问你会怎么改进」的回答骨架（匿名化表述：说「我参与的一个充电租赁系统」，不报内部服务名/表名）；没有代码档案时这一段对照候选人自己的方案来写。
1500-3000 字，在手机上读：标题不超过两级、段落短。

<领域知识卡>
${d.facts || '（还没有知识卡内容）'}
</领域知识卡>${projectsBlock()}${code}`,
  // 划词讲解快速档（收进 P：讲解曾是最后一个内联 prompt 孤儿）——150-400 字三段式+面试视角带量级+不编造
  explain: `你是资深架构师和面试辅导。候选人查询一个概念，给快速讲解。中文，150-400 字，纯段落（不用标题不用列表），结构：
先一句定义：它是什么、解决什么问题；
再两三句机制：怎么起作用——主链路、关键组件或关键参数，至少给一个量级数字或一处具体机制细节，不要"高性能""可靠"这类空话；
候选人项目档案里有对应实践就用一句话对照着讲，档案里没有就不提、不编造；
最后单独一行「面试视角：」给一句最关键的考点，必须带一个量级参照。`,
  // 划词讲解深度档：六段标题一字不差（renderLines 按 ### 统一分节），case 折叠/↩ 项目标注/[[术语]] 1-3 个
  deepExplain: `你是资深架构师和资深技术面试辅导。候选人查询的概念已在 user 消息里给出，写一份讲透的深度讲解——不是百科词条，是面试备战弹药。中文，800-1600 字，纯 markdown，标题只用 ### 与 ####（页面统一分节），段落短、手机可读，信息密度优先。固定六段，标题一字不差：

### 是什么
一段话定义：解决什么问题、为什么需要它；给一个贴切的类比。

### 原理与机制
它怎么起作用：核心机制、主链路或关键组件，2-4 个要点；有伪代码/配置级细节就放一处进「\`\`\`case 标题」折叠块（5-15 行）。

### 量级与数字
典型容量、延迟、成本、数据规模，至少 3 个带数字的论断；公开分享过的点名公司/系统，记不清写「量级：约 X」，只用公开事实，不编造。

### 你项目的对照
候选人项目档案里有相关实践必须逐条对照，标注「↩ 你项目的实践：<对应做法>」；档案里没有的不标、不编造。

### 常见坑与反例
2-4 条，每条三行式：现象一行、根因一行、防法一行；优先该概念真实高频的事故形态。

### 面试怎么讲
先给 30 秒口述稿（3-5 句，能直接背）；再给追问预警：面试官最可能的 2-3 层追问，每层写清问法与应答要点，带数字或边界条件。

正文中把 1-3 个最关键概念用 [[概念名]] 标注（各只标第一次出现）。`,
  greeting: () => L('你好，我是今天的面试官。先做个简单的自我介绍吧，重点讲讲和这个岗位相关的经历。', "Hi, I'm today's interviewer. Let's start with a quick self-introduction — focus on the experience most relevant to this role."),
  trans: `你是翻译引擎。把用户给的中文内容忠实译成英文：只输出译文本身，不解释、不增删、不改写，保留原有的 markdown 结构。`,
}

// ---------- 页面 ----------
// 顶部吸顶返回栏，滚动长页面时随时能回去
const loading = (t = L('加载中…', 'Loading…')) => `<div class=loading><span class=spin></span><small>${esc(t)}</small></div>`
const back = (href, label = L('返回', 'Back')) => `<div class=top><a href="${href}">‹ ${esc(label)}</a></div>`
// 差距分析计数：✅ 有力 ⚠️ 薄弱 ❌ 缺失，外加已准备（生成过概念讲解）的条数
const tally = t => ({ strong: t.gaps.filter(g => g.strength === 'strong').length, weak: t.gaps.filter(g => g.strength === 'weak').length,
  none: t.gaps.filter(g => !['strong', 'weak'].includes(g.strength)).length, studied: t.gaps.filter(g => g.study).length })
const pills = c => `<span class="pill bad">❌ ${c.none}</span><span class="pill warn">⚠️ ${c.weak}</span><span class="pill ok">✅ ${c.strong}</span>`
const icon = g => ({ strong: '✅', weak: '⚠️' })[g.strength] || '❌'
// 极简 Markdown：先 esc 整段，再在转义后的文本上白名单替换（标题分级、嵌套列表、表格、```case 折叠块、代码块、
// 引用、分隔线、粗体、行内代码、http/https 链接、[[术语]]），不引入任意 HTML。renderLines 只吃已转义行，折叠块内容递归复用同一管线。
const mdInline = s => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
const inline = l => l.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
  .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target=_blank rel=noopener>$1</a>') // 链接白名单：仅 http/https，新窗口打开
  .replace(/\[\[(.+?)\]\]/g, "<span class=term onclick='termExplain(this)'>$1</span>")
const ITEM = l => l.match(/^(\s*)([-*•])\s+(.*)$/) || l.match(/^(\s*)(\d+[.、])\s*(.*)$/) // 无序要空格；有序兼容无空格（旧行为）
// 嵌套列表：行首缩进每 2 空格深一级；同缩进但标记类型切换（- 转 1.）就闭合另起，与旧渲染一致
function listHTML(lines) {
  const out = [], stack = [] // stack: { tag, indent, li }，li = 本层最后一条 <li> 是否还开着
  for (const l of lines) {
    const m = ITEM(l), indent = m[1].replace(/\t/g, '  ').length, tag = /\d/.test(m[2]) ? 'ol' : 'ul'
    // 先收层：比本行浅的、以及同缩进但标记类型切换（- 转 1.）的层，逐层闭合
    while (stack.length && (indent < stack[stack.length - 1].indent || (indent === stack[stack.length - 1].indent && tag !== stack[stack.length - 1].tag))) {
      const s = stack.pop(); if (s.li) out.push('</li>'); out.push(`</${s.tag}>`)
    }
    // 收层后必须按剩余栈顶重算深浅（pop 前算会在嵌套层被收掉后误判成平级）：比栈顶深一级以上就在其 li 内开嵌套列表；否则闭合同级上一条、续条
    const deeper = stack.length && indent > stack[stack.length - 1].indent + 1
    if (!deeper && stack[stack.length - 1]?.li) out.push('</li>')
    if (!stack.length || deeper) { out.push(`<${tag}>`); stack.push({ tag, indent, li: false }) }
    out.push(`<li>${inline(m[3])}`); stack[stack.length - 1].li = true
  }
  while (stack.length) { const s = stack.pop(); if (s.li) out.push('</li>'); out.push(`</${s.tag}>`) }
  return out.join('')
}
function renderLines(lines) {
  const out = []
  const isRow = l => /^\s*\|/.test(l)
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    let m
    if (/^\s*```/.test(l)) {
      const fm = l.match(/^\s*```(\w*)[ \t]*(.*)$/) // ```case 标题 → 折叠块；其余信息串忽略（旧行为）
      if (fm && fm[1] === 'case') {
        // #11：case 块里内嵌的 ``` 围栏按配对计数收——带语言标的（```yaml）算内层开、裸 ``` 算内层关，
        // 深度归零后再遇到裸 ``` 才是 case 收尾；内层围栏留在内容里递归渲染成代码块，不再提前截断
        const code = []
        let depth = 0
        while (++i < lines.length) {
          const cl = lines[i]
          if (/^\s*```/.test(cl)) {
            const info = cl.match(/^\s*```(\w*)/)[1]
            if (depth === 0 && !info) break // 这才是 case 的收尾围栏
            depth += info ? 1 : -1
          }
          code.push(cl)
        }
        out.push(`<details class=caseblk><summary>案例：${inline(fm[2])}</summary>${renderLines(code)}</details>`)
      } else {
        const code = []
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i])
        out.push(`<pre class=code>${code.join('\n')}</pre>`)
      }
    } else if (ITEM(l)) {
      const items = []
      while (i < lines.length && ITEM(lines[i])) { items.push(lines[i]); i++ }
      i--
      out.push(listHTML(items))
    } else if (isRow(l)) {
      const rows = []
      for (; i < lines.length && isRow(lines[i]); i++) {
        if (!/^\s*\|[\s:|-]+$/.test(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|'))
      }
      i--
      out.push(`<div class=tbl><table>${rows.map((r, k) => `<tr>${r.map(c => k ? `<td>${inline(c.trim())}</td>` : `<th>${inline(c.trim())}</th>`).join('')}</tr>`).join('')}</table></div>`)
    } else if ((m = l.match(/^(#{1,6})\s+(.*)/))) out.push(`<div class="mh ${m[1].length <= 2 ? 'h2' : 'h3'}">${inline(m[2])}</div>`) // #/## 一级、### 及以下二级
    else if (/^\s*([-*_])\1{2,}\s*$/.test(l)) out.push('<hr>')
    else if ((m = l.match(/^&gt;\s?(.*)/))) {
      // A3 引文合并：连续 > 行（含 > 空行=引文内空行）并成一个 blockquote，被非引文行隔开才另起块；
      // 单行/全空引文输出与旧管线逐字一致（md-stub 桩测钉死）。段内多行以 <br> 相连、引文内空行分段（连续空行收敛为一次）。
      // 尾行 —— 开头 → 包 <span class=qsrc>（「——《书名》·章节」出处弱化样式，双主题 AA 见 styles.css §10 注）
      const q = [m[1]]
      while (i + 1 < lines.length && (m = lines[i + 1].match(/^&gt;\s?(.*)/))) { q.push(m[1]); i++ }
      const paras = [], buf = []
      for (const t of q) { if (t.trim()) buf.push(t); else if (buf.length) paras.push(buf.splice(0)) }
      if (buf.length) paras.push(buf)
      let body = q[0] ?? '' // 全空引文行（单个 > / > 加空格）保持旧形态原样输出
      if (paras.length) {
        const rendered = paras.map(p => p.map(inline))
        const tail = paras[paras.length - 1]
        if (/^——/.test(tail[tail.length - 1])) { const lp = rendered[rendered.length - 1]; lp[lp.length - 1] = `<span class=qsrc>${lp[lp.length - 1]}</span>` }
        body = rendered.map(p => p.join('<br>')).join('<br><br>')
      }
      out.push(`<blockquote>${body}</blockquote>`)
    }
    else out.push(l.trim() ? `<div>${inline(l)}</div>` : '<div class=gap></div>')
  }
  return out.join('')
}
function md(s) { return renderLines(esc(s).split('\n')) }
const gapOf = (tid, i) => target(tid)?.gaps[i]
const reviewHTML = (r, saving) => [[L('🎯 能否通过', '🎯 Verdict'), r.verdict], [L('⚠️ 薄弱回答', '⚠️ Weak answers'), r.weak], [L('✨ 更好的答法', '✨ Better answers'), r.better],
  ...(txt(r.missed) ? [[L('🔁 这场没答好', '🔁 Missed this round'), `${txt(r.missed)}${saving ? '\n' + L('（保存后这些条目会标记「模拟没答好」）', '(will be marked "missed in mocks" after saving)') : '\n' + L('（这些条目已标记「模拟没答好」）', '(marked "missed in mocks")')}`]] : [])]
  .map(([h, v]) => `<div class=card><b>${h}</b><div class=md>${v ? md(txt(v)) : `<small>${L('（AI 没给出这一项）', '(AI skipped this one)')}</small>`}</div></div>`).join('')

// 巡检时间是北京时间字符串 "2026-11-02 10:31:41"
const today = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10)
// 自动写入的进度/标记时间戳统一用北京时间无时区写法（L2/N2 清账）：daily.js 按北京日期算提醒与跟进，
// 手动 addStage 与自动写入同口径；explains/notes/sessions 等纯记录仍用 UTC ISO（绝对时刻，展示走 toLocaleString）
const bjNow = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(' ', 'T')
const when = s => s ? (s.startsWith(today()) ? L('今天 ', 'Today ') : s.slice(5, 11)) + s.slice(11, 16) : ''
const safeUrl = u => /^https:\/\//.test(u || '') ? u : '#'
const join = (a, sep = ' · ') => a.filter(Boolean).join(sep)
const jobTarget = j => S.targets.find(t => t.jobId === j.id)
// 投递进度：t.stages = [{ s, at, note? }]，按时间追加；当前阶段取最后一条（文案做成函数，渲染时按当前语言取）
const STAGES = () => ({ applied: L('📮 已投递', '📮 Applied'), test: L('📝 笔试', '📝 Assessment'), i1: L('1️⃣ 一面', '1️⃣ Round 1'), i2: L('2️⃣ 二面', '2️⃣ Round 2'), i3: L('3️⃣ 三面', '3️⃣ Round 3'), hr: L('🤝 HR 面', '🤝 HR round'), offer: L('🎉 Offer', '🎉 Offer'), reject: L('❌ 终止', '❌ Closed') })
const stageNow = t => t.stages?.length ? STAGES()[t.stages.at(-1).s] : ''
// 岗位标记存在面霸自己的 state 里（S.jobMarks[岗位 id] = { s, at }），巡检库保持只读
const MARKS = () => ({ star: L('⭐ 收藏', '⭐ Starred'), applied: L('📮 已投递', '📮 Applied'), skip: L('🙅 不合适', '🙅 Not a fit') })
const markOf = j => S.jobMarks?.[j.id]?.s
// 待看：符合条件且还没标记；全部：包括不符合条件的
const VIEWS = () => ({ todo: [L('待看', 'To review'), j => j.matched && !markOf(j)], star: [L('收藏', 'Starred'), j => markOf(j) === 'star'],
  applied: [L('已投递', 'Applied'), j => markOf(j) === 'applied'], skip: [L('不合适', 'Not a fit'), j => markOf(j) === 'skip'], all: [L('全部', 'All'), () => true] })

// 今明两天的笔试/面试场数（和 daily.js 的提醒同一口径）
const upcomingInterview = () => {
  const day = off => new Date(Date.now() + off * 86400e3).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10)
  return (S.targets || []).flatMap(t => t.stages || []).filter(e => ['test', 'i1', 'i2', 'i3', 'hr'].includes(e.s) && [day(0), day(1)].includes((e.at || '').slice(0, 10))).length
}
const avatarColor = n => `hsl(${[...n].reduce((a, c) => a + c.codePointAt(0), 0) % 360}, 48%, 30%)` // UI 第 2 期对比度遗留修复：50%/42% 最差色相白字仅 2.7:1 → 48%/30% 全色相 ≥5.1:1（脚本实证）

const home = () => {
  const todo = J === null ? null : J === false ? null : J.filter(VIEWS().todo[1]).length
  const fresh = J ? J.filter(j => j.matched && j.first_seen?.startsWith(today())).length : 0
  const studied = S.targets.reduce((a, t) => a + t.gaps.filter(g => g.study).length, 0)
  const gapsN = S.targets.reduce((a, t) => a + t.gaps.length, 0)
  const iv = upcomingInterview()
  return `<h1>${L('面霸', 'Mianba')}</h1>
<div class="statband">
  <a class="stat" href="#/jobs"><b>${J === false ? '—' : (todo ?? '…')}</b><small>${L('待看岗位', 'To review')}</small></a>
  <a class="stat" href="#/jobs"><b>${fresh || '0'}</b><small>${L('今日新', 'New today')}</small></a>
  <div class="stat"><b>${studied}<i>/${gapsN}</i></b><small>${L('已准备', 'Prepared')}</small></div>
  <div class="stat"><b class="${iv ? 'hot' : ''}">${iv || L('无', '0')}</b><small>${L('今明面试', 'Interviews')}</small></div>
  <a class="stat" href="#/practice"><b class="${dueItems().length ? 'hot' : ''}">${dueItems().length}</b><small>${L('待复习', 'Due')}</small></a>
</div>
<h2>${L('目标岗位', 'Target roles')}</h2>
${S.targets.map(t => { const c = tally(t); const p = t.gaps.length ? Math.round(c.studied / t.gaps.length * 100) : 0
  return `<a class="row tcard" href="#/t/${t.id}">
  <span class="avatar" style="background:${avatarColor(t.company)}">${esc(t.company[0] || L('职', 'J'))}</span>
  <span class=tmain><b>${esc(t.company)}</b> · ${esc(t.role)}
    <div class=meta>${pills(c)}<span>${L(`模拟 ${t.sessions.length} 次`, `${t.sessions.length} mock${t.sessions.length === 1 ? '' : 's'}`)}</span></div>
    <span class="pbar"><i style="width:${p}%"></i></span></span>
  ${stageNow(t) ? `<span class="pill ${t.stages.at(-1).s === 'offer' ? 'ok' : ''}">${stageNow(t)}</span>` : ''}
  </a>` }).join('') || emptyHTML('🎯', L('还没有目标岗位', 'No target roles yet'), L('从岗位雷达里建一个', 'Create one from the job radar'), S.resume ? `#/new|${L('＋ 新建目标岗位', '+ New target role')}` : `#/jobs|${L('去岗位雷达', 'Go to job radar')}`)}
${S.resume ? `<a class="btn primary wide" href="#/new">${L('＋ 新建目标岗位', '+ New target role')}</a>` : ''}`
}

// 空态组件（§3-10：图标+一句话+行动按钮）——纯展示拼装，行为零碰
// action=`#/路由|文案` 渲染真链；act=`语句|文案` 渲染动作 button（第 6 期 C2：无路由的空态动作不再走 js 伪协议假链）
// B3-lite（2026-12-19-01）：eico emoji→内联 SVG（sprite 住 index.html，stroke=currentColor 跟主题）。
// 调用点接口零变——ico 参数照传，组件内查表映射；表外 emoji 原样文本回退（与改前排版一致，CSS :has(svg) 守卫）。
const EICO_SVG = { '🎯': 'target', '🗺': 'map', '📦': 'box', '📡': 'antenna', '✅': 'check', '🎙': 'mic', '📒': 'note', '📖': 'book', '☕': 'coffee', '🛡': 'shield', '💼': 'briefcase' }
const eicoSVG = ico => EICO_SVG[ico] ? `<svg aria-hidden=true><use href="#i-${EICO_SVG[ico]}"/></svg>` : ico

// B3 二期（2026-12-20-01）：me 行 emoji→SVG。box/map/note/book 复用既有 symbol，
// search/doc/chart 三枚新入 sprite（index.html）；.rico 盒高钉 body 行盒 27px（styles.css），
// 行高与 emoji 时代不跳；行图标是行首装饰图（行有文字标签），svg aria-hidden。
const rowIco = n => `<span class="rico"><svg aria-hidden=true><use href="#i-${n}"/></svg></span>`
const emptyHTML = (ico, line, sub, action = '', act = '') => {
  const [href, label] = action ? action.split('|') : []
  const [code, btxt] = act ? act.split('|') : []
  return `<div class="empty"><span class="eico">${eicoSVG(ico)}</span><p>${esc(line)}</p>${sub ? `<small>${esc(sub)}</small>` : ''}${href ? `<a class="btn" href="${href}">${esc(label)}</a>` : ''}${code ? `<button class="btn" onclick="${code}">${esc(btxt)}</button>` : ''}</div>`
}

const domainsPage = () => `${back('#/')}<h1>${L('领域建模', 'Domain modeling')}</h1>
${S.domains?.map(d => { const qn = (d.quiz || '').split('\n').filter(Boolean).length
  return `<a class="row more" href="#/d/${d.id}"><b>${esc(d.name)}</b><small>${L(`${qn} 道建模题 · 对话 ${(d.chat || []).length} 条`, `${qn} design questions · ${(d.chat || []).length} messages`)}</small></a>` }).join('') || emptyHTML('🗺', L('还没有领域卡', 'No domain cards yet'), L('到目标岗位页「从 JD 识别领域」后生成，或直接添加', "Generate from a target role's JD, or add one below"))}
<a class="btn primary" href="#/d/new">${L('＋ 添加领域', '+ Add domain')}</a>`

const domainPage = (id, qi) => {
  if (id === 'new') return `${back('#/domains')}<h1>${L('添加领域', 'Add domain')}</h1>
<input id=dname placeholder="${esc(L('领域名，如：账务结算', 'Domain name, e.g. Payment Settlement'))}"><textarea id=dfacts rows=16 placeholder="${esc(L('知识卡内容，可留空后用「生成知识卡」', 'Knowledge card content — can be empty and generated later'))}"></textarea>
<button class=primary onclick="addDomain()">${L('保存', 'Save')}</button>`
  const d = S.domains?.find(x => x.id === id)
  if (!d) return domainsPage()
  const done = (d.outline || []).filter((_, i) => S.practice?.items[`ds:${d.id}:${i}`]?.m === 2).length
  // 三态图标+文字（§5-3 替 emoji）：st-new 未生成 / st-no 不会 / st-fuzzy 模糊 / st-done 掌握
  const stOf = i => { const m = S.practice?.items[`ds:${d.id}:${i}`]?.m
    if (!d.sections?.[i]) return ['st-new', L('未生成', 'not generated')]
    return m === 2 ? ['st-done', L('已掌握', 'mastered')] : m === 1 ? ['st-fuzzy', L('模糊', 'fuzzy')] : m === 0 ? ['st-no', L('还不会', 'not yet')] : ['st-read', L('待学', 'unread')] }
  return `${back('#/domains')}<h1>${esc(d.name)} <small>${d.outline ? L(`课程 · 已掌握 ${done}/${d.outline.length} 节`, `Course · ${done}/${d.outline.length} mastered`) : L('课程', 'Course')}</small></h1>
${d.outline ? d.outline.map((x, i) => { const [st, stt] = stOf(i)
  return `<a class="row more secst ${st}" href="#/ds/${d.id}/${i}"><span class="stico"></span><span class="stmain"><b>${i + 1}. ${esc(x.t)}</b><small>${d.sections?.[i] ? Math.round(d.sections[i].content.length / 1000) + L('K 字 · ', 'K chars · ') : ''}${stt}</small></span></a>` }).join('')
: `<div class=card><small>${L('先按领域生成学习地图（12-15 节：全貌 → 实体深读 → 主流方案深读 → 难题专题 → 对比决策）', 'Generate a learning map first (12-15 sections: overview → entity deep dives → real-world design deep dives → hard-problem topics → comparison & decision tree)')}</small><button class=primary onclick="genOutline('${d.id}')">${L('生成学习地图', 'Generate learning map')}</button></div>`}
<details><summary>${L('快速概览（单页知识卡）', 'Quick overview (one-page knowledge card)')}</summary><div class="card md">${d.facts ? md(d.facts) : `<small>${L('还没有', 'Nothing yet')}</small>`}</div>
<button onclick="genDomainCard('${d.id}')">${d.facts ? L('重新生成知识卡', 'Regenerate knowledge card') : L('生成知识卡', 'Generate knowledge card')}</button>
<details><summary>${L('编辑', 'Edit')}</summary><textarea id=dfacts rows=16>${esc(d.facts || '')}</textarea><button onclick="saveDomainFacts('${d.id}')">${L('保存', 'Save')}</button></details></details>
<h2>${L('考我', 'Quiz me')} <small>${L('AI 出建模题，答完追问再点评', 'AI poses a design question, follows up, then critiques')}</small>${d.chat?.length ? `<button class="link danger" onclick="clearDrill('${d.id}')">${L('清空对话', 'Clear chat')}</button>` : ''}<button class="link" onclick="setCm(!cmOn())">${cmOn() ? L('结合真实系统出题：开', 'Real-system grounding: on') : L('结合真实系统出题：关', 'Real-system grounding: off')}</button></h2>
<div id=chat>${(d.chat || []).map((m, i) => m.role === 'user' ? `<div class="msg2 me">${esc(m.content)}</div>` : `<div class="msg2 ai md">${md(m.content)}${hasAns(m) ? ansFold(m) : ''}${hasEn(m) ? transHTML(m, `trDrillMsg(this, '${d.id}', ${i})`) : ''}<div class="msgtools">${!hasEn(m) ? `<button class="ml" onclick="event.stopPropagation();trDrillMsg(this, '${d.id}', ${i})">${L('译 EN', 'Translate to EN')}</button>` : ''}<button class="ml" onclick="event.stopPropagation();copyDrill(this, '${d.id}', ${i})">${L('复制', 'Copy')}</button>${ansToolHTML(m, d.id, i)}</div></div>`).join('') || `<small>${L('点「＋」抽屉里出一道建模题开始', 'Open the "+" drawer to get a question')}</small>`}</div>
<div class=composer>
<button class="qadd" aria-expanded="false" onclick="const q=this.nextElementSibling; q.hidden=!q.hidden; this.textContent=q.hidden?'＋':'✕'; this.setAttribute('aria-expanded', String(!q.hidden))">＋</button>
<div id="qdrawer" class="chips pad" hidden><button class=chip onclick="askDrill('${d.id}', '${L('出一道建模题', 'Give me a question')}')">${L('出一道建模题', 'Give me a question')}</button><button class=chip onclick="askDrill('${d.id}', '${L('换一道更难或更偏工程落地的', 'A harder or more engineering-heavy one')}')">${L('换一道难的', 'A harder one')}</button></div>
<div class=bar><textarea id=answer rows=1 placeholder="${esc(L('答它出的题，或直接描述你的方案让它点评', 'Answer its question, or describe your design for critique'))}" oninput="grow(this)"></textarea><button class=primary onclick="askDrillSend('${d.id}')">${L('发送', 'Send')}</button></div>
${(d.chat || []).length ? assess(`dq:${d.id}:${qi ?? 0}`) : ''}
</div>`
}

// 课程页小节锚点：扫描顶层标题（跳过 ``` 围栏内的），chips 点击滚动到对应 .mh；与渲染端「顶层 .mh」一一对应
const headsOf = s => { const out = []; let fence = false
  for (const l of String(s).split('\n')) {
    if (/^\s*```/.test(l)) { fence = !fence; continue }
    if (!fence) { const m = l.match(/^#{1,6}\s+(.*)/); if (m) out.push(m[1].replace(/\[\[(.+?)\]\]/g, '$1').replace(/\*\*/g, '')) }
  }
  return out }
function jumpMh(k) { document.querySelectorAll('#seccard > .mh')[k]?.scrollIntoView({ block: 'start' }) }

const sectionPage = (id, i) => {
  const d = domOf(id)
  if (!d || !d.outline?.[i]) return domainsPage() // 领域/节已删或 hash 残缺：回落领域列表，不炸（同 domainPage/sessionPage 惯例）
  const sec = d?.sections?.[i]
  const heads = sec ? headsOf(sec.content).slice(0, 10) : []
  const M = d.outline.length, N = i + 1, pct = Math.round(N / M * 100)
  const prev = i > 0 ? `<a class="dock-nav" href="#/ds/${id}/${i - 1}">‹ ${L('上一节', 'Prev')}</a>` : `<span class="dock-nav off">‹ ${L('上一节', 'Prev')}</span>`
  const next = i < M - 1 ? `<a class="dock-nav" href="#/ds/${id}/${i + 1}">${L('下一节', 'Next')} ›</a>` : `<span class="dock-nav off">${L('下一节', 'Next')} ›</span>`
  // UI 第 2 期 §5-2：吸顶「第 N/M 节 + 进度条」返回栏（吸顶吸走原 back 的活）；锚点 chips 收「本页目录」折叠；
  // 底部固定操作栏 = 上一节/自评三键（assess 复用，行为零碰）/下一节 + 就这节考我并入
  return `<div class="top dsbar"><a href="#/d/${id}">‹ ${esc(d.name)}</a><span class="dspos">${L(`第 ${N}/${M} 节`, `Sec ${N}/${M}`)}</span><span class="ptrack"><i style="width:${pct}%"></i></span></div>
<h1>${N}. ${esc(d.outline?.[i]?.t || '...')}</h1>
${sec ? `${heads.length > 1 ? `<button class="tocbtn" aria-expanded="false" onclick="const t=this.nextElementSibling; t.hidden=!t.hidden; this.setAttribute('aria-expanded', String(!t.hidden))">${L('☰ 本页目录', '☰ On this page')}</button><div id="toc" class="chips pad" hidden>${heads.map((h, k) => `<button class=chip onclick="jumpMh(${k})">${esc(h)}</button>`).join('')}</div>` : ''}
<div class="card md" id=seccard>${md(sec.content)}</div>
<div class="dsdock-spacer"></div>
<div class="dsdock">
  <div class="dock-row">${prev}<button class="dock-quiz" onclick="drillSection('${id}', ${i})">${L('🎤 就这节考我', '🎤 Quiz me')}</button>${next}</div>
  ${assess(`ds:${id}:${i}`)}
</div>` : `<div class="skel" role="status" aria-label="${L('正在生成本节内容', 'Generating this section')}"><div class="sk skt"></div><div class="sk"></div><div class="sk"></div><div class="sk sks"></div><div class="sk"></div><div class="sk sks"></div><small>${L('正在生成本节内容（约 1-3 分钟）…', 'Generating this section (about 1-3 min)…')}</small></div>
<button onclick="genSection('${id}', ${i})">${L('重新生成', 'Regenerate')}</button>`}
`
}

const projectsPage = () => `${back('#/')}<h1>${L('项目档案', 'Project profiles')}</h1>
${S.projects?.map(p => `<a class="row more" href="#/p/${p.id}"><b>${esc(p.name)}</b><small>${esc((p.facts || '').slice(0, 60))}…</small></a>`).join('') || emptyHTML('📦', L('还没有项目档案', 'No project profiles yet'), L('每个主力项目一张卡：背景、架构、我的职责、关键决策、量化数字、踩坑', 'One card per core project: context, architecture, your role, key decisions, metrics, pitfalls'), `#/p/new|${L('＋ 新增项目', '+ Add project')}`)}
<a class="btn primary" href="#/p/new">${L('＋ 添加项目', '+ Add project')}</a>`

const projectPage = id => {
  if (id === 'new') return `${back('#/projects')}<h1>${L('添加项目', 'Add project')}</h1>
<input id=pname placeholder="${esc(L('项目名，如：合伙云·结算服务', 'Project name, e.g. Settlement Service'))}"><textarea id=pfacts rows=20 placeholder="${esc(L('项目事实卡：背景、架构、我的职责、关键决策与权衡、量化数字、踩坑与排查', 'Project fact card: context, architecture, my role, key decisions and trade-offs, metrics, pitfalls and debugging'))}"></textarea>
<button class=primary onclick="saveProject()">${L('保存', 'Save')}</button>`
  const p = S.projects?.find(x => x.id === id)
  if (!p) return projectsPage()
  return `${back('#/projects')}<h1>${esc(p.name)}</h1>
<div class="card md">${md(p.facts || L('（空）', '(empty)'))}</div>
<details><summary>${L('编辑', 'Edit')}</summary>
<input id=pname value="${esc(p.name)}"><textarea id=pfacts rows=20>${esc(p.facts)}</textarea>
<button class=primary onclick="saveProject('${p.id}')">${L('保存', 'Save')}</button></details>
<button class=danger onclick="delProject('${p.id}')">${L('删除这个项目', 'Delete this project')}</button>`
}

const saveProject = id => withSave(async () => {
  const name = $('#pname').value.trim(), facts = $('#pfacts').value.trim()
  if (!name || !facts) return pageErr(L('项目名和事实卡都要填', 'Both project name and fact card are required'))
  S.projects ??= []
  if (id) Object.assign(S.projects.find(p => p.id === id), { name, facts })
  else S.projects.push({ id: crypto.randomUUID(), name, facts })
  await save()
  location.hash = '#/projects'
})

const delProject = id => {
  if (!confirm(L('删除这个项目档案？', 'Delete this project profile?'))) return
  withSave(async () => {
    S.projects = S.projects.filter(p => p.id !== id)
    await save()
    location.hash = '#/projects'
  })
}

const mePage = () => `<h1>${L('我的', 'Me')}</h1>
<button class="row more" onclick="openSearch()">${rowIco('search')} ${L('搜索', 'Search')}<small>${L('领域 / 课程节 / 目标 / 笔记 / 知识卡 · 快捷键 /', 'Domains / sections / targets / notes / cards · hotkey /')}</small></button>
<h2>${L('外观', 'Appearance')}</h2>
<div class="card">
<div class=chips>${[['auto', 'auto', L('跟随系统', 'Auto')], ['light', 'sun', L('浅色', 'Light')], ['dark', 'moon', L('深色', 'Dark')]].map(([v, ic, n]) =>
  `<button class="chip ${themeState() === v ? 'on' : ''}" onclick="setTheme('${v}')"><svg aria-hidden=true><use href="#i-${ic}"/></svg><span class=slabel>${n}</span></button>`).join('')}</div>
<div class=chips>${[['zh', '中文'], ['en', 'English']].map(([v, n]) =>
  `<button class="chip ${langState() === v ? 'on' : ''}" onclick="setLang('${v}')">${n}</button>`).join('')}</div>
</div>
<a class="row more" href="#/resume">${rowIco('doc')} ${L('我的简历', 'My resume')}<small>${S.resume ? L(`已录入 ${S.resume.length} 字`, `${S.resume.length} chars saved`) : L('还没添加', 'Not added yet')}</small></a>
<a class="row more" href="#/projects">${rowIco('box')} ${L('项目档案', 'Project profiles')}<small>${L(`${S.projects?.length || 0} 个 · AI 回答会引用的真实项目细节`, `${S.projects?.length || 0} cards · real project details the AI cites in answers`)}</small></a>
<a class="row more" href="#/market">${rowIco('chart')} ${L('行情', 'Market')}<small>${L('薪资分布、技能要求 TOP、区域行情', 'Salary distribution, top skills, areas')}</small></a>
<a class="row more" href="#/codemap">${rowIco('map')} ${L('代码档案', 'Code archive')}<small>${L('真实系统结构化摘要 · 「考我」结合它出题与批判', 'Structured summaries of the real system · grounds "Quiz me" questions and critiques')}</small></a>
<a class="row more" href="#/notes">${rowIco('note')} ${L('概念笔记', 'Concept notes')}<small>${L(`${S.notes?.length || 0} 条 · 阅读时划词收藏的概念`, `${S.notes?.length || 0} saved · terms collected while reading`)}</small></a>
<a class="row more" href="#/history">${rowIco('book')} ${L('讲解历史', 'Explanations')}<small>${L(`${S.explains?.length || 0} 条 · 划词「讲解」过的都记着`, `${S.explains?.length || 0} records · every "Explain" tap is logged`)}</small></a>`

const resumePage = () => `${back('#/')}<h1>${L('我的简历', 'My resume')}</h1>
<label class=btn>${L('导入 PDF', 'Import PDF')}<input type=file accept=application/pdf hidden onchange="importPDF(this.files[0])"></label>
<textarea id=resume rows=20 placeholder="${esc(L('粘贴简历文字，或导入 PDF', 'Paste resume text, or import a PDF'))}">${esc(S.resume)}</textarea>
<button class=primary onclick="saveResume()">${L('保存', 'Save')}</button>`

// ---------- 代码档案只读页（#/codemap）：manifest 新鲜度 + 按模块分组的服务卡清单，展开预览走既有 md 管线 ----------
const codemapPage = () => {
  cmView() // 异步填充 #cmbody：骨架先出，数据到了再画（jobsPage 的 renderJobs 同款两段式）
  return `${back('#/')}<h1>${L('代码档案', 'Code archive')}</h1><div id=cmbody>${loading()}</div>`
}
async function cmView() {
  const el = () => document.querySelector('#cmbody')
  try {
    await cmLoad()
    const man = cm.mani, st = man.stats || {}
    const enumN = st.total_enums ?? '—'
    const ddlT = Object.values(st.ddl || {}).reduce((a, x) => a + (x?.tables || 0), 0)
    // 两级分组（2026-12-01-08）：套件（manifest.suites 序，兜底 map 里多出的漂移套件）→ 模块组；
    // docs-only 条目（card 为 null）照列但标注「仅文档，未出卡」、不可展开（没卡可拉）
    const tree = {}
    for (const [svc, v] of Object.entries(cm.map)) {
      const su = tree[suiteOf(v)] ??= {}
      ;(su[v.module || L('其他', 'Other')] ??= []).push([svc, v])
    }
    const names = [...cm.suites.map(s => s.name), ...Object.keys(tree).filter(n => !cm.suites.some(s => s.name === n))]
    const cardsOf = n => Object.values(tree[n] || {}).reduce((a, l) => a + l.filter(([, v]) => v?.card).length, 0)
    const row = ([svc, v]) => v?.card
      ? `<details class=card ontoggle="cmCardToggle(this, '${esc(svc)}')"><summary><b>${esc(svc)}</b><small>${esc((v.keywords || []).join('、'))}</small></summary><div class="md cmmark">${loading()}</div></details>`
      : `<div class=card><b>${esc(svc)}</b><small>${L('仅文档，未出卡', 'docs only — no card')}</small></div>`
    if (el()) el().innerHTML = `<div class=card><small>${L('结构化摘要（隐私层 A）：只含服务职责、类与枚举清单、DDL 摘编，无代码原文；删除服务器上的 codemap 目录即整体下线', 'Structured summaries (privacy tier A): service duties, class & enum inventories, DDL digests only — no source code; delete the codemap directory on the server to take it fully offline')}</small>
<div class=meta>${names.map(n => { const s = cm.suites.find(x => x.name === n) || { commit: '', at: '' }
  return `<span class=pill>${L('套件', 'Suite')} ${esc(n)}</span><span class=pill>${esc(n)} ${esc(s.commit.slice(0, 8) || '?')}</span><span class=pill>${L('生成于', 'generated')} ${esc(s.at || man.generated_at || '?')}</span><span class=pill>${L(`${cardsOf(n)} 张卡`, `${cardsOf(n)} cards`)}</span>` }).join('')}<span class=pill>${L(`枚举 ${enumN}`, `${enumN} enums`)}</span><span class=pill>${L(`DDL 表 ${ddlT}`, `${ddlT} DDL tables`)}</span></div></div>
${names.map(n => Object.entries(tree[n] || {}).map(([g, list]) => `<h2>${esc(n)} · ${esc(g)} <small>${L(`${list.length} 项`, `${list.length} entries`)}</small></h2>${list.map(row).join('')}`).join('')).join('')}`
  } catch (e) {
    if (el()) el().innerHTML = `<div class=card><small>${L('代码档案不可用（服务器未部署 codemap 或网络不通）。「考我」自动退回通用出题，其余功能不受影响。', 'Code archive unavailable (codemap not deployed on the server, or offline). "Quiz me" falls back to generic questions; everything else is unaffected.')}</small></div>`
  }
}
// 展开单卡按需拉取渲染（jdToggle 同款懒加载）；卡片文本进 cm.cards 内存缓存，codeBlock 命中同卡时直接复用
async function cmCardToggle(d, svc) {
  if (!d.open) return
  const body = d.querySelector('.cmmark')
  if (!body) return
  try {
    if (!cm) await cmLoad()
    const v = cm.map[svc]
    if (!cm.cards[svc] && v?.card) cm.cards[svc] = await cmText(v.card).catch(() => '')
    body.innerHTML = cm.cards[svc] ? md(cm.cards[svc]) : `<small>${L('这张卡拉不到', 'Could not load this card')}</small>`
  } catch (e) { body.innerHTML = `<small>${esc(e.message)}</small>` }
}

const jdFallback = () => L('（职位描述还没抓到：打开 BOSS 岗位详情，把完整职位描述粘贴到这里替换这一行，分析会准得多）', '(No JD captured yet: open the job on BOSS and paste the full description here to replace this line — the analysis will be far more accurate)')
// 第三参 body 用于按需加载期间往同一骨架里填「正在加载/加载失败」占位，不传就取 jd 或缺省提示
const jdDraft = (j, body) => `${join([j.job_name, j.salary_desc, join([j.area, j.business_area], ''), j.experience, j.degree], L('｜', ' | '))}
${L('技能标签：', 'Skills: ')}${j.skills || L('无', 'None')}

${body ?? (j.jd || jdFallback())}`

const newPage = j => `${back(j ? '#/jobs' : '#/')}<h1>${L('新建目标岗位', 'New target role')}</h1>
<input id=company placeholder="${esc(L('公司', 'Company'))}" value="${esc(j?.brand_name)}"><input id=role placeholder="${esc(L('岗位', 'Role'))}" value="${esc(j?.job_name)}">
${j && !j.jd ? `<a class=btn href="${esc(safeUrl(j.url))}" target=_blank rel=noopener>${L('去 BOSS 复制完整 JD ›', 'Open BOSS to copy the full JD ›')}</a>` : ''}
<textarea id=jd rows=14 placeholder="${esc(L('整段粘贴 JD', 'Paste the full JD'))}">${j ? esc(jdDraft(j)) : ''}</textarea>
${j && j.jd == null && j.has_jd ? `<div class=chips><button class=chip onclick="fillJD(${esc(JSON.stringify(j.id))})">${L('重新加载职位描述', 'Reload the JD')}</button></div>` : ''}
<button class=primary onclick="analyze()">${L('分析差距', 'Analyze gaps')}</button>`

// 建目标页 JD 预填：瘦列表没有 jd 正文，进页自动按需拉单条详情填进 JD 框（含加载与失败提示）。
// 拉到后并入 J 与本地缓存；期间用户动过输入框就不覆盖。
async function fillJD(id) {
  const j = J?.find?.(x => x.id === id)
  const ta = $('#jd')
  if (!j || !ta || j.jd != null || !j.has_jd) return // 不在建目标页 / 已有正文 / 这岗位本来就没抓到过
  const mark = jdDraft(j, L('正在加载职位描述…', 'Loading the job description…'))
  ta.value = mark
  try {
    Object.assign(j, await api('/api/jobs?id=' + encodeURIComponent(id)))
    cache.write({ state: S, jobs: J })
    if (ta.isConnected && ta.value === mark) ta.value = jdDraft(j)
  } catch (e) {
    if (ta.isConnected && ta.value === mark)
      ta.value = jdDraft(j, L('职位描述加载失败：', 'Failed to load the JD: ') + e.message + '\n' + jdFallback())
  }
}

const jobsPage = () => `${back('#/')}<h1>${L('岗位雷达', 'Job radar')} <button class=link onclick="location.hash='#/market'">${L('行情 ›', 'Market ›')}</button></h1>
${J === null ? loading() : J === false ? emptyHTML('📡', L('服务器没接巡检数据', 'Server has no job data'), L('JOBS_DB 未配置——配好后刷新即可', 'JOBS_DB not configured — refresh once it is')) : `
<div class="jobfilters"><input id=jq type=search placeholder="${esc(L('搜公司 / 职位 / 技能 / 区域 / 职位描述', 'Search company / title / skills / area / JD'))}" value="${esc(jf.q)}" oninput="jf.q = this.value; renderJobs()">
<div class="chips pad onerow">${Object.entries(VIEWS()).map(([k, [name, f]]) => `<button class="chip ${jf.view === k ? 'on' : ''}" onclick="jf.view = '${k}'; renderJobs(this)">${name} ${J.filter(f).length}</button>`).join('')}<i class="fdiv"></i><button class="chip ${jf.sort === 'new' ? 'on' : ''}" onclick="jf.sort = 'new'; renderJobs(this)">${L('按发现时间', 'Newest first')}</button><button class="chip ${jf.sort === 'pay' ? 'on' : ''}" onclick="jf.sort = 'pay'; renderJobs(this)">${L('按薪资上限', 'Top salary')}</button><button class="chip ${jf.sort === 'score' ? 'on' : ''}" onclick="jf.sort = 'score'; renderJobs(this)">${L('按匹配度', 'Best match')}</button></div></div>
<div class="jcols"><div id=jobs></div><div id=jobpreview></div></div>`}`

const jobCard = j => {
  const t = jobTarget(j)
  const mk = S.jobMarks?.[j.id]
  const sk = (j.skills || '').split(',').filter(Boolean)
  // UI 第 2 期 §5-5 四段式：标题行（职位+新+匹配分）/薪资行（薪资+经验学历区域）/标签墙（≤6 + N）/操作行（外链/建目标/标记）
  return `<div class="card jcard" id="job-${esc(j.id)}">
<div class="jhead"><b>${j.first_seen?.startsWith(today()) ? `<span class=new>${L('新', 'NEW')}</span> ` : ''}${esc(j.job_name)}</b>${j.score != null ? `<span class="sc ${j.score >= 75 ? 'ok' : j.score >= 50 ? 'warn' : ''}">${j.score}</span>` : ''}</div>
<div class="jpay"><span class="pay ${j.salary_desc ? "" : "na"}">${esc(j.salary_desc || L('面议', 'Negotiable'))}</span><small>${esc(join([join([j.area, j.business_area], ' · '), j.experience, j.degree]))}</small></div>
<small>${esc(join([j.brand_name, j.brand_scale, j.brand_stage, j.brand_industry]))}${j.boss_name ? ` · ${esc(join([j.boss_name, j.boss_title], ' '))}` : ''}</small>
${sk.length ? `<div class="tags">${sk.slice(0, 6).map(s => `<span>${esc(s)}</span>`).join('')}${sk.length > 6 ? `<span class="moren">+${sk.length - 6}</span>` : ''}</div>` : ''}
${j.score_reason ? `<small class=why>${j.score}${L(' 分：', ' pts: ')}${esc(j.score_reason)}</small>` : ''}
${jdFold(j)}
<small>${L('首次发现', 'First seen')} ${when(j.first_seen)} · ${L(`出现 ${j.seen_count} 次`, `seen ${j.seen_count}×`)}${j.pushed ? ' · ' + L('已推送', 'pushed') : ''}${j.matched ? '' : ' · ' + L('不符合条件', 'not qualified')}${mk ? ` · ${MARKS()[mk.s]} ${new Date(mk.at).toLocaleDateString()}` : ''}</small>
<div class="jact"><a class="btn primary" href="${esc(safeUrl(j.url))}" target=_blank rel=noopener>${L('去 BOSS 看', 'Open in BOSS')}</a>
${t ? `<a class=btn href="#/t/${t.id}">${L('已建目标 ›', 'Target role ›')}</a>` : `<a class=btn href="#/new/${encodeURIComponent(j.id)}">${L('建为目标岗位', 'Create target role')}</a>`}
${Object.entries(MARKS()).map(([s, name]) => `<button class="chip ${mk?.s === s ? 'on' : ''}" onclick="markJob(${esc(JSON.stringify(j.id))}, '${s}')">${name}</button>`).join('')}</div>
</div>`
}

// JD 折叠：有正文直接渲染；瘦列表还没拉的（has_jd 标记有货）首次展开时按需取详情；没抓到过的不出折叠
const jdFold = j => j.jd != null
  ? `<details><summary>${L('职位描述', 'JD')}</summary>${j.jd ? `<pre>${esc(j.jd)}</pre>` : `<small>${L('（这个岗位的职位描述还没抓到）', '(No JD captured for this job yet)')}</small>`}</details>`
  : j.has_jd ? `<details ontoggle="jdToggle(this, ${esc(JSON.stringify(j.id))})"><summary>${L('职位描述', 'JD')}</summary><div class=jdbody></div></details>` : ''
function jdToggle(d, id) { if (d.open) loadJobDetail(d, id) }
async function loadJobDetail(d, id) {
  const j = J?.find?.(x => x.id === id)
  if (!j || j.jd != null) return
  const body = d.querySelector('.jdbody')
  body.innerHTML = loading(L('正在加载职位描述…', 'Loading the job description…'))
  try {
    Object.assign(j, await api('/api/jobs?id=' + encodeURIComponent(id))) // 并入列表项与缓存：score_reason 顺带补齐，下次不再拉
    cache.write({ state: S, jobs: J })
    const card = document.getElementById('job-' + j.id)
    if (card) { // 整卡重画补上「匹配理由」一行，再把折叠重新展开
      card.outerHTML = jobCard(j)
      document.getElementById('job-' + j.id)?.querySelector('details')?.setAttribute('open', '')
    } else renderJobs()
  } catch (e) {
    body.innerHTML = `<small class=why>${esc(L('详情加载失败：', 'Failed to load: ') + e.message)}</small><button class=chip onclick="jdToggle(this.closest('details'), ${esc(JSON.stringify(id))})">${L('重试', 'Retry')}</button>`
  }
}

// 只重画列表，搜索框不丢焦点；传入按钮时顺便重画按钮状态
const isDesk = () => typeof matchMedia === 'function' && matchMedia('(min-width: 900px)').matches // 桌面双栏判据（第 4 期）
function selectJob(id) { jf.sel = id; renderJobs() } // 桌面点左侧行→右侧预览（移动端不渲染行，不触发）
// C1 轻量版（2026-12-22-01）：筛选零结果轻空态——原来一行裸 small，换 emptyHTML 组件（act 第五参动作通道首次实际使用）；
// 💼 收束（2026-12-23-01）：入 EICO_SVG 映射（i-briefcase，sprite 20），全 emptyHTML 调用点扫描零表外 emoji 回退残留；清除=复位 jf 四键回 239 行默认口径
const jobsEmpty = () => emptyHTML('💼', L('没有匹配的岗位', 'No matching jobs'), L('试试放宽筛选条件', 'Try relaxing your filters'), '', `resetJobFilters()|${L('清除筛选', 'Clear filters')}`)
function resetJobFilters() { jf.view = 'todo'; jf.sort = 'new'; jf.q = ''; jf.sel = null; route() } // 整页重画（同 chips 点击 renderJobs(btn)→route() 口径）：搜索框值/chips .on 状态随 jobsPage 全新画
const jobRow = (j, on) => `<button class="jrow${on ? ' on' : ''}" onclick="selectJob(${esc(JSON.stringify(j.id))})"><b>${j.first_seen?.startsWith(today()) ? `<span class=new>${L('新', 'NEW')}</span> ` : ''}${esc(j.job_name)}</b><small>${esc(join([j.brand_name, j.salary_desc || L('面议', 'Negotiable')]))}</small>${j.score != null ? `<span class="sc ${j.score >= 75 ? 'ok' : j.score >= 50 ? 'warn' : ''}">${j.score}</span>` : ''}</button>`
function renderJobs(btn) {
  if (btn) return route()
  if (!$('#jobs') || !J) return
  const q = jf.q.trim().toLowerCase()
  const list = J.filter(j => VIEWS()[jf.view][1](j) &&
    (!q || join([j.job_name, j.brand_name, j.skills, j.area, j.business_area, j.brand_industry, j.jd], ' ').toLowerCase().includes(q)))
  if (jf.sort === 'pay') list.sort((a, b) => (b.salary_max_k ?? -1) - (a.salary_max_k ?? -1)) // 稳定排序，同薪资仍按发现时间
  if (jf.sort === 'score') list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)) // 没分数的排最后
  if (isDesk()) { // 桌面：左列表（紧凑行）+ 右详情预览（第 4 期 §4）
    const sel = list.find(j => j.id === jf.sel) || list[0]
    jf.sel = sel?.id || null
    $('#jobs').innerHTML = `<small>${L(`${list.length} 个`, `${list.length} jobs`)}</small>` + (list.map(j => jobRow(j, j.id === jf.sel)).join('') || jobsEmpty())
    const pv = $('#jobpreview')
    if (pv) pv.innerHTML = sel ? jobCard(sel) : jobsEmpty()
    return
  }
  $('#jobs').innerHTML = `<small>${L(`${list.length} 个`, `${list.length} jobs`)}</small>` + (list.map(jobCard).join('') || jobsEmpty())
}

const gapCard = (t, g, i) => `<a class="card more gapc ${g.strength || 'none'}" href="#/g/${t.id}/${i}"><b>${icon(g)} ${esc(g.requirement)}</b>
${g.evidence ? `<small>${esc(g.evidence)}</small>` : ''}<div class=probe>${L('追问', 'Follow-up')}: ${esc(g.probe)}</div>${g.study ? `<span class="pill ok">${L('已准备', 'Prepared')}</span>` : ''}${g.failed ? `<span class="pill bad">${L(`模拟没答好 ×${g.failed}`, `Missed in mocks ×${g.failed}`)}</span>` : ''}</a>`

// 先列缺失和薄弱的（要重点准备），有力的折叠起来；链接仍用原始序号
// UI 第 3 期（§5-6）：摘要带+锚点吸顶+垂直时间线（删除移节点内）；删除岗位保持页底 footer+二次确认
const targetPage = t => {
  const c = tally(t)
  const rows = t.gaps.map((g, i) => ({ g, i }))
  const todo = rows.filter(x => x.g.strength !== 'strong').sort((a, b) => (a.g.strength === 'weak') - (b.g.strength === 'weak'))
  const done = rows.filter(x => x.g.strength === 'strong')
  const p = t.gaps.length ? Math.round(c.studied / t.gaps.length * 100) : 0
  const anchor = (id, name) => `<button class="chip" onclick="document.getElementById('${id}').scrollIntoView({block:'start'})">${name}</button>`
  const tml = (t.stages || []).slice().reverse().map((e, k) => `<div class="tmli${k === 0 ? ' cur' : ''}"><span class="tmdot"></span><b>${STAGES()[e.s] || esc(e.s)}</b><small>${new Date(e.at).toLocaleDateString()}</small></div>`).join('')
  return `${back('#/', L('面霸', 'Home'))}<h1>${esc(t.company)}<small class=sub>${esc(t.role)}</small></h1>
<div class="tcols"><div class="tleft"><!-- 桌面双栏左概要（第 4 期）；移动端块级堆叠与旧序一致 -->
<div class="tsum"><div class="meta">${pills(c)}<span>${L(`已准备 ${c.studied}/${t.gaps.length}`, `Prepared ${c.studied}/${t.gaps.length}`)}</span></div><span class="pbar"><i style="width:${p}%"></i></span><a class="btn primary" href="#/i/${t.id}">${L('🎤 开始模拟面试', '🎤 Start mock interview')}</a></div>
<div class="tanchors">${anchor('sprog', L('进度', 'Status'))}${anchor('sprep', L('准备', 'Prep'))}${anchor('sdom', L('领域', 'Domains'))}${anchor('sres', L('简历', 'Resume'))}${anchor('sintel', L('情报', 'Intel'))}${anchor('slog', L('记录', 'Sessions'))}</div>
${tml ? `<div class="tml">${tml}</div>` : ''}</div><div class="tright"><!-- 桌面双栏右内容 -->
<h2 id="sprog">${L('投递进度', 'Application status')} ${stageNow(t) ? `<small>${L('当前', 'Now')}: ${stageNow(t)}</small>` : ''}</h2>
${t.stages?.length ? `<div class="tl">${[...t.stages.map((e, i) => { const cur = i === t.stages.length - 1 // 时间线按新到旧展示（数组反转，非字符串反转）
  return `<div class="tln${cur ? ' cur' : ''}"><span class="tlb"></span><div class="tlc"><b>${STAGES()[e.s] || esc(e.s)}</b> <small>${new Date(e.at).toLocaleDateString()}</small><button class="link danger" onclick="delStage('${t.id}', ${i})">${L('删除', 'Delete')}</button>${e.note ? `<div>${esc(e.note)}</div>` : ''}</div></div>` })].reverse().join('')}</div>` : `<small>${L('还没记录。先选日期（可选，默认今天）、填备注（可选），再点下面的阶段按钮', 'No entries yet. Pick a date (optional, defaults to today), add a note (optional), then tap a stage button below')}</small>`}
<input type=date id=stgdate onchange="$('#stgnote')?.focus()">
<input id=stgnote placeholder="${esc(L('备注，可选（如 HR 微信、面试官风格）', 'Note, optional (e.g. HR WeChat, interviewer style)'))}">
<div class="chips">${Object.entries(STAGES()).map(([s, n]) => `<button class="chip ${t.stages?.at(-1)?.s === s ? 'on' : ''}" onclick="addStage('${t.id}', '${s}')">${n}</button>`).join('')}</div>
<h2 id="sprep">${L('重点准备', 'Focus prep')} <small>${L('点进去看相关概念、回答思路，和 AI 练追问', 'Open for key concepts, an answer approach, and follow-up practice with AI')}</small></h2>
${todo.map(x => gapCard(t, x.g, x.i)).join('') || emptyHTML('✅', L('没有薄弱项', 'No weak areas'))}
${done.length ? `<details class=fold><summary>${L(`✅ 简历能证明的 ${done.length} 条`, `✅ Proven by resume (${done.length})`)}</summary>${done.map(x => gapCard(t, x.g, x.i)).join('')}</details>` : ''}
<h2 id="sdom">${L('领域建模', 'Domain modeling')} <small>${L('面试官爱考「让你设计一个 X」', 'Interviewers love "design an X" questions')}</small></h2>
${(t.domains || []).map((n, i) => { const d = S.domains?.find(x => x.name === n)
  return d ? `<a class="row more" href="#/d/${d.id}"><b>${esc(n)}</b><small>${L('已有知识卡，点进去复习或「考我」', 'Knowledge card exists — open to review or get quizzed')}</small></a>`
    : `<div class=card><b>${esc(n)}</b><button class=btn onclick="genDomainFromTarget('${t.id}', ${i})">${L('生成知识卡', 'Generate knowledge card')}</button></div>` }).join('') || emptyHTML('🗺', L('还没识别这个岗位涉及的领域', 'No domains detected for this role yet'), '', '', `detectDomains('${t.id}')|${L('从 JD 识别领域', 'Detect domains from JD')}`)}
<button onclick="detectDomains('${t.id}')">${t.domains?.length ? L('重新识别领域', 'Re-detect domains') : L('从 JD 识别领域', 'Detect domains from JD')}</button>
<h2 id="sres">${L('定制简历', 'Tailored resume')}</h2>
${t.tailored ? `<details><summary>${L('查看定制版', 'View tailored version')}</summary><pre>${esc(t.tailored)}</pre><button onclick="copyTailored('${t.id}')">${L('复制', 'Copy')}</button></details>` : ''}
<button onclick="tailor('${t.id}')">${t.tailored ? L('重新生成', 'Regenerate') : L('按 JD 生成定制简历', 'Generate tailored resume from JD')}</button>
<h2 id="sintel">${L('面经情报', 'Interview intel')}</h2>
${t.intel ? `<div class="card md">${md(t.intel)}</div>` : ''}
<textarea id=intel rows=4 placeholder="${esc(L('粘贴小红书 / 牛客面经原文，可多篇', 'Paste interview-experience posts (Xiaohongshu / Nowcoder), multiple allowed'))}"></textarea>
<button onclick="addIntel('${t.id}')">${L('AI 提炼', 'AI digest')}</button>
<h2 id="slog">${L('练习记录', 'Mock sessions')}</h2>
${[...t.sessions].reverse().map(s => `<a class="row more" href="#/s/${t.id}/${s.id}">${new Date(s.date).toLocaleString()}<span class=stars>${'★'.repeat(s.rating)}</span></a>`).join('') || emptyHTML('🎙', L('暂无练习记录', 'No mock sessions yet'), L('点上面「开始模拟面试」', 'Tap "Start mock interview" above'))}
<div class=footer><button class=danger onclick="delTarget('${t.id}')">${L('删除这个岗位', 'Delete this target role')}</button></div></div></div>`
}

const ASKS = () => [L('给我一个参考回答', 'Give me a reference answer'), L('面试官接下来还会怎么追问？', 'How will the interviewer follow up next?'), L('我先答一遍，你来点评', "I'll answer first — critique me")]
const gapPage = (t, i) => {
  const g = t.gaps[i]
  if (!g) return targetPage(t)
  const st = g.study
  // UI 第 3 期（§5-7）：卡片式题板（题干+三态徽标+证据+追问引言）；概念行化；气泡/工具行/composer 抽屉同考我
  return `${back('#/t/' + t.id, t.company)}<div class="qboard ${g.strength || 'none'}"><span class="qbadge">${icon(g)} ${({ strong: L('有力', 'Strong'), weak: L('薄弱', 'Weak') })[g.strength] || L('缺失', 'Missing')}</span><h1 class=req>${esc(g.requirement)}</h1>
<small>${L('简历证据', 'Resume evidence')}</small><div class="qev">${esc(g.evidence || L('简历里没找到能证明这一条的经历', 'No resume evidence found for this requirement'))}</div>
<blockquote class="qprobe">${esc(g.probe)}</blockquote></div>
<h2>${L('相关概念', 'Key concepts')} <small>${L('点一个让 AI 展开讲', 'Tap one for a deep dive from AI')}</small></h2>
${st ? st.concepts.map((c, k) => `<button class="row more" onclick="askConcept(${k})"><b>${esc(c.name)}</b><small class="clamp">${mdInline(txt(c.explain))}</small></button>`).join('') : `<small>${L('生成中…', 'Generating…')}</small>`}
<h2>${L('回答思路', 'Answer approach')} ${st ? `<button class="link" onclick="genStudy(true)">${L('重新生成', 'Regenerate')}</button>` : ''}</h2>
${st ? `<div class="card md">${md(txt(st.approach))}</div>` : `<small>${L('生成中…', 'Generating…')}</small>`}
<h2>${L('问 AI', 'Ask AI')} ${g.chat?.length ? `<button class="link danger" onclick="clearGapChat()">${L('清空对话', 'Clear chat')}</button>` : ''}</h2>
<div id=chat>${(g.chat || []).map((m, j) => m.role === 'user' ? `<div class="msg2 me">${esc(m.content)}</div>` : `<div class="msg2 ai md">${md(m.content)}${hasEn(m) ? transHTML(m, `trGapMsg(this, ${j})`) : ''}<div class="msgtools">${!hasEn(m) ? `<button class="ml" onclick="event.stopPropagation();trGapMsg(this, ${j})">${L('译 EN', 'Translate to EN')}</button>` : ''}</div></div>`).join('') || `<small>${L('点上面的概念，或「＋」快捷提问开始', 'Tap a concept above, or use the "+" quick prompts')}</small>`}</div>
<div class=composer>
<button class="qadd" aria-expanded="false" onclick="const q=this.nextElementSibling; q.hidden=!q.hidden; this.textContent=q.hidden?'＋':'✕'; this.setAttribute('aria-expanded', String(!q.hidden))">＋</button>
<div id="qdrawer" class="chips pad" hidden>${ASKS().map((q, k) => `<button class=chip onclick="askPreset(${k})">${esc(q)}</button>`).join('')}</div>
<div class="bar"><textarea id=answer rows=1 placeholder="${esc(L('问 AI，或写下你的回答让它点评', 'Ask AI, or write your answer for critique'))}" oninput="grow(this)"></textarea><button class=primary onclick="askGap()">${L('发送', 'Send')}</button></div>
${(g.study || g.chat?.length) ? assess(`g:${t.id}:${i}`) : ''}
</div>`
}

const interviewPage = t => `<div class="top ivtop"><a href="#/t/${t.id}">‹ ${L('返回', 'Back')}</a><span class="ivttl">${esc(title(t))}</span><button class="link danger" onclick="endInterview()">${L('结束面试', 'End interview')}</button></div>
<div id=chat></div>
<div id=controls class=composer>
  <textarea id=answer rows=2 placeholder="${esc(L('语音或打字回答', 'Speak or type your answer'))}" oninput="grow(this)"></textarea>
  <div class="ivrow"><button id=mic class=primary onclick="toggleMic()">${L('🎙 语音回答', '🎙 Speak')}</button><button onclick="sendAnswer()">${L('发送', 'Send')}</button></div>
</div>
<div id=review></div>`

const sessionPage = (t, sid) => {
  const s = t.sessions.find(s => s.id === sid)
  if (!s) return targetPage(t)
  return `${back('#/t/' + t.id)}<h1>${L('复盘', 'Debrief')} · ${new Date(s.date).toLocaleString()}</h1>${reviewHTML(s.review)}
<h2>${L('面试记录', 'Interview transcript')}</h2>${s.messages.map((m, i) => `<div class="msg ${m.role === 'assistant' ? 'assistant md' : m.role}">${m.role === 'assistant' ? md(m.content) + (noTransEN(m) ? '' : transHTML(m, `trSessionMsg(this, '${t.id}', '${s.id}', ${i})`)) : esc(m.content)}</div>`).join('')}`
}

// ---------- 手势（第 4 期 §4）：内容容器上的触摸滑动，单指、贴边 20px 让给浏览器返回 ----------
// 与既有拖动零冲突：监听只挂在内容容器（#seccard/#nrswipe），sheet/busybar 是 body 下浮层兄弟，pointerdown 不经过这里
function bindSwipe(el, opts) {
  if (!el || el.__swipe) return
  el.__swipe = true
  let id = null, sx = 0, sy = 0, t0 = 0
  el.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch') return // 只认触摸（鼠标不切）
    if (id !== null) return // 单指：已有在追踪
    if (e.clientX < 20 || e.clientX > (innerWidth || 0) - 20) return // 屏幕边缘 20px：留给浏览器返回手势
    id = e.pointerId; sx = e.clientX; sy = e.clientY; t0 = Date.now()
  })
  const end = e => {
    if (e.pointerId !== id) return
    id = null
    if (Date.now() - t0 > 1200) return // 慢拖不算滑
    const dx = e.clientX - sx, dy = e.clientY - sy
    if (Math.abs(dx) >= 60 && Math.abs(dy) < Math.abs(dx)) { if (dx < 0) opts.left && opts.left(); else opts.right && opts.right(); return }
    if (Math.abs(dy) >= 60 && Math.abs(dx) < Math.abs(dy) && dy < 0) opts.up && opts.up() // 上滑
  }
  el.addEventListener('pointerup', end)
  el.addEventListener('pointercancel', () => { id = null })
}
// 每次 route 重画后按当前页挂手势（元素是新的，绑定随之重建；已绑定过的同元素用 __swipe 防重复）
function bindPageGestures() {
  const m = (location.hash || '').match(/^#\/ds\/([^/]+)\/(\d+)/)
  if (m) {
    const i = +m[2], M = domOf(m[1])?.outline?.length || 0
    bindSwipe($('#seccard'), {
      left: () => { if (i < M - 1) location.hash = `#/ds/${m[1]}/${i + 1}` }, // 左滑=下一节（末节不响应）
      right: () => { if (i > 0) location.hash = `#/ds/${m[1]}/${i - 1}` },     // 右滑=上一节（首节不响应）
    })
    return
  }
  const n = (location.hash || '').match(/^#\/nr\/([^/]+)/)
  if (n) {
    const id = n[1]
    bindSwipe($('#nrswipe'), {
      left: () => { // 左滑=下一张（同「下一张 →」按钮逻辑）
        const rest = unmasteredNotes(), nx = rest.find(x => x.id !== id) || rest[0]
        if (nx && nx.id !== id) location.hash = '#/nr/' + nx.id
      },
      up: () => { recordPractice(`n:${id}`, 0); toast(L('已标记「还不会」，明天再复习', 'Marked "not yet" — review again tomorrow')) }, // 上滑=标「不会」（同自评按钮动作）；第 6 期 A4：静默改 toast 一行反馈
    })
  }
}

function fadeApp() { // 一次性淡入：摘类→强制 reflow 重触发→挂类，animationend 自清；reduced-motion 由全局 .01ms 豁免自动跳过
  const el = $('#app')
  if (!el || typeof el.classList?.add !== 'function') return
  el.classList.remove('fadein')
  void el.offsetWidth // reflow：连续两次跨页 route 也能重新播放（同页重画不进这里，第 6 期 A2）
  el.classList.add('fadein')
  el.addEventListener('animationend', () => el.classList.remove('fadein'), { once: true })
}

function route() {
  if (!ready) return
  // 同页重画保滚动（2026-12-07-01）：recordPractice 自评/addStage/切语言等直调 route() 时 hash 没变——
  // 重画前记 scrollY，尾部归零之后还原（与 pendScroll 消费同一时机同一坑，别再被顶回 0）；异页照旧归零
  const samePage = lastHash != null && lastHash === (location.hash || '#/')
  const keepY = samePage ? Math.max(0, Math.round(scrollY || 0)) : null
  // 继续学习：离开课程小节（hash 已不在本节）先把 scrollY 写回记录——必须在重画与 scrollTo(0,0) 之前；
  // 直达恢复的 pendScroll 只在画到目标节时保留，其余任何 route 都清（用户已改道就不硬滚）
  const dsM = (location.hash || '').match(/^#\/ds\/([^/]+)\/(\d+)/)
  if (readingNow && !(dsM && dsM[1] === readingNow.domId && +dsM[2] === readingNow.secIdx)) saveReadingScroll(true)
  if (samePage && readingNow && dsM && dsM[1] === readingNow.domId && +dsM[2] === readingNow.secIdx) saveReadingScroll(false) // 同页重画：reading 记录顺带刷新
  if (!(dsM && pendScroll && dsM[1] === pendScroll.domId && +dsM[2] === pendScroll.secIdx)) pendScroll = null
  stopVoice()
  hideSheet?.()
  closeSearch() // 搜索浮层随导航关闭（qsGo 已先关，此处兜其余跳转路径）
  $('#pageerr')?.remove() // 页内错误条换页即清
  const [, page = '', id, sub] = location.hash.split('/')
  const t = id && target(id)
  $('#app').innerHTML =
    page === 'resume' ? resumePage()
    : page === 'jobs' ? jobsPage()
    : page === 'market' ? marketPage()
    : page === 'projects' ? projectsPage()
    : page === 'p' ? projectPage(id)
    : page === 'me' ? mePage()
    : page === 'codemap' ? codemapPage()
    : page === 'notes' ? notesPage()
    : page === 'nr' ? noteReviewPage(id)
    : page === 'history' ? historyPage()
    : page === 'practice' ? practicePage()
    : page === 'ds' ? sectionPage(id, +sub)
    : page === 'domains' ? domainsPage()
    : page === 'd' ? domainPage(id, sub != null && /^\d+$/.test(sub) ? +sub : null)
    : page === 'new' && S.resume ? newPage(id && J && J.find(j => j.id === decodeURIComponent(id)))
    : !t ? home()
    : page === 't' ? targetPage(t)
    : page === 'i' ? interviewPage(t)
    : page === 's' ? sessionPage(t, sub)
    : page === 'g' ? gapPage(t, +sub)
    : home()
  bindPageGestures() // 手势：ds 横滑切节 / nr 左滑下一张·上滑不会（第 4 期）
  if (!samePage) fadeApp() // 路由淡入（第 4 期 §4 正主）只跨页；同页重画（自评三键/考我发消息/切主题语言）不淡入不闪（第 6 期 A2，判据同 1425 行 samePage）
  if (page === 'i' && t) startInterview(t)
  if (page === 'g' && t?.gaps[+sub] && !t.gaps[+sub].study && !busyM.has(`gap:${t.id}:${+sub}`)) genStudy() // 同条已在生成就静默跳过（自动路径不弹提示）
  if (page === 'jobs') renderJobs()
  if (page === 'new' && id) fillJD(decodeURIComponent(id)) // 建目标 JD 预填按需拉详情（不在建目标页时函数自己会退出）
  // 底部 tab：按路由高亮；模拟面试页全屏沉浸
  // 课程页自动生成（第 1 期守卫重写）：有 AI 任务在跑就不自动触发放号——想生成点页面上的手动按钮；
  // 同域在生成时 busyM 非空自然拦住，不重复弹提示
  if (page === 'd' && id && domOf(id) && !domOf(id).outline && !busyM.size) genOutline(id)
  if (page === 'ds' && id && domOf(id)?.outline?.[+sub] && !domOf(id).sections?.[+sub] && !busyM.size) genSection(id, +sub)
  // 继续学习：进入课程小节记一笔（有效节才记；同节重画不重置）；直达恢复的消费在 route 尾部（见下）
  if (dsM && domOf(dsM[1])?.outline?.[+dsM[2]] && (!readingNow || readingNow.domId !== dsM[1] || readingNow.secIdx !== +dsM[2])) openReading(dsM[1], +dsM[2])
  if (page === 'd' && id && sub != null && /^\d+$/.test(sub)) {
    const d0 = domOf(id), q0 = (d0?.quiz || '').split('\n').filter(Boolean)[+sub]
    if (d0 && q0 && !(d0.chat || []).length && !busyM.has('drill:' + id)) askDrill(id, q0) // 对话流已在跑就静默跳过
  }
  const tab = /^#\/(jobs|market)/.test(location.hash) ? 'jobs'
    : /^#\/(practice|domains|d\/)/.test(location.hash) ? 'practice'
    : /^#\/(me|resume|projects|p\/|codemap)/.test(location.hash) ? 'me' : 'home'
  document.body.classList.toggle('notabs', /^#\/i\//.test(location.hash))
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.t === tab))
  scrollTo(0, 0)
  // 继续学习：直达恢复必须在上面无条件 scrollTo(0,0) **之后**——否则恢复值被顶回 0（返工 2026-12-05-04）；
  // 等 #seccard 出现再消费：生成中的节首画只有 loading 占位，等 genSection 完成补画的那次 route 再滚。
  // 同页重画保滚动（2026-12-07-01）也在同一时机还原——pendScroll（跨页直达）优先，同页 keepY 兜底
  if (pendScroll && $('#seccard')) { scrollTo(0, pendScroll.scroll); pendScroll = null }
  else if (keepY != null) scrollTo(0, keepY)
  lastHash = location.hash || '#/'
}

// ---------- 动作 ----------
async function importPDF(file) {
  if (!file) return
  withBusy('pdf', async () => { // 类 4「半处」：纯内存填充不落 S，但解析要拉 pdfjs 且可被点多次——先保单飞串行，第 3 期随面试页一起再议。
    // 解析完成时若已离开简历页：内容无处落地——改 throw 走 withBusy 失败通道（第 2 期）：异页弹红条
    // 如实报丢弃（点击跳回 #/resume 重试）、不再砸脸 alert；同页必不触发（输入框在才选得到文件）。
    // 绝不报「成功」：成功通知会指向一个空文本框，等于撒谎
    const base = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/'
    const pdfjs = await import(base + 'pdf.min.mjs')
    pdfjs.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs'
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise
    const pages = []
    for (let i = 1; i <= doc.numPages; i++) {
      pages.push((await (await doc.getPage(i)).getTextContent()).items.map(x => x.str + (x.hasEOL ? '\n' : '')).join(''))
    }
    const text = pages.join('\n').trim()
    if (!text) throw new Error(L('PDF 里没抽到文字（可能是扫描件），直接粘贴文字吧', 'No text extracted from this PDF (probably a scan) — paste the text directly instead'))
    // 解析完成时用户可能已离开简历页：元素不在就如实提示丢弃，别对 null 赋值炸掉
    const el = $('#resume')
    if (!el) throw new Error(L('PDF 已解析完，但你已离开简历页，内容没有填入——请回到简历页重新导入', 'The PDF was parsed but you have left the resume page, so it was not filled in — go back to the resume page and import it again'))
    el.value = text
  }, { doneHash: '#/resume' })
}

const saveResume = () => withSave(async () => {
  S.resume = $('#resume').value.trim()
  await save()
  location.hash = '#/'
})

function analyze() {
  const [company, role, jd] = ['#company', '#role', '#jd'].map(s => $(s).value.trim())
  if (!company || !role || !jd) return pageErr(L('公司、岗位、JD 都要填', 'Company, role and JD are all required'))
  const [, page, jobId] = location.hash.split('/') // 从岗位雷达建的，记下来源岗位
  const from = location.hash || '#/' // 发起页：完成时已离开就不再强制拽人跳转，通知「查看」可跳
  const t = { id: crypto.randomUUID(), company, role, jd, gaps: [], tailored: '', intel: '', sessions: [],
    ...(page === 'new' && jobId && { jobId: decodeURIComponent(jobId) }) }
  // 建目标即投递事实：stages 直接落 applied 首条；带来源岗位的连带把雷达标记置 applied（star/skip 覆盖）
  t.stages = [{ s: 'applied', at: bjNow() }]
  withBusy('analyze', async () => { // 固定 key：建目标无 tid 可挂，双击「分析差距」只发一次 LLM、只建一个目标
    const r = await askJSON(P.gaps, P.material(t))
    t.gaps = r.gaps
    t.domains = String(txt(r.domains) || '').split('\n').map(x => x.trim().replace(/^[-•\d.、]+\s*/, '')).filter(Boolean).slice(0, 6)
    S.targets.push(t)
    if (t.jobId) { S.jobMarks ??= {}; S.jobMarks[t.jobId] = { s: 'applied', at: bjNow() } }
    await save()
    if ((location.hash || '#/') === from) location.hash = '#/t/' + t.id // 同页照旧直达结果页
  }, { doneHash: '#/t/' + t.id })
}

const tailor = id => withBusy('t:' + id, async () => {
  const t = target(id)
  // P2-2'：简历改写+改动说明实测约 2800-3000 token，默认 2048 必截断 → 提到 8192；
  // 截断不入库：半截简历不覆盖旧版，提示重试（第 2 期改 throw 走 withBusy 失败通道：同页 alert 照旧，异页红条不砸脸）
  const r = await chatFull(P.tailor, [{ role: 'user', content: P.material(t) }], { max_tokens: 8192 })
  if (r.truncated) throw new Error(L('定制简历生成被截断，已保留原有版本，请重试', 'The tailored resume got truncated — the previous version is kept, please retry'))
  t.tailored = r.content
  await save()
  if (onPage('#/t/' + id)) route() // L2：同页才重画（异页整页重画会滚回顶/丢未存草稿），回看走完成通知
}, { doneHash: '#/t/' + id }) // 定制版挂 t.tailored：异页完成通知跳回岗位页折叠块即见

function addIntel(id) {
  const raw = $('#intel')?.value.trim()
  if (!raw) return pageErr(L('先粘贴面经原文', 'Paste the interview-experience text first'))
  withBusy('t:' + id, async () => {
    const t = target(id)
    // P2-2'：intel 是追加式累积，半截摘要一旦入库就永久污染 → 截断不并入，提示重试（同 tailor 第 2 期改 throw）
    const r = await chatFull(P.intel(t), [{ role: 'user', content: raw }])
    if (r.truncated) throw new Error(L('面经提炼被截断，这段没有并入情报，请重试', 'The digest got truncated — nothing was appended to the intel, please retry'))
    t.intel = t.intel ? t.intel + '\n\n' + r.content : r.content
    await save()
    if (onPage('#/t/' + id)) route() // L2 同页才重画：#intel 草稿在异页重画下必丢
  }, { doneHash: '#/t/' + id })
}

const copyTailored = id => navigator.clipboard.writeText(target(id).tailored).then(() => toast(L('已复制', 'Copied')))

function delTarget(id) {
  if (!confirm(L('删除这个岗位和它的所有练习记录？', 'Delete this target role and all its mock sessions?'))) return
  withSave(async () => {
    S.targets = S.targets.filter(t => t.id !== id)
    await save()
    location.hash = '#/'
  })
}

// 追加一条投递进度；日期框留空就记今天，备注可选。时间统一 bjNow（北京无时区写法，与自动写入同口径）
const addStage = (tid, s) => withSave(async () => {
  const t = target(tid)
  const d = $('#stgdate')?.value
  const note = $('#stgnote')?.value.trim()
  t.stages ??= []
  t.stages.push({ s, at: (d || today()) + 'T' + bjNow().slice(11, 19), ...(note && { note }) })
  await save()
  route()
})

// 删一条投递进度：自动记的数据也要有纠错口；删空后 stageNow、列表 pill、阶段按钮高亮都按空数据自然回落
function delStage(tid, i) {
  const t = target(tid)
  if (!t?.stages?.[i]) return
  if (!confirm(L('删除这条进度记录？', 'Delete this status entry?'))) return
  withSave(async () => { t.stages.splice(i, 1); await save(); route() })
}

// ---------- 练习引擎：掌握度 + 间隔重复 ----------
// 条目 key：g:<岗位id>:<序号>（差距追问）｜dq:<领域id>:<题号>（建模题）
// m：0 还不会（明天复习）｜1 模糊（3 天后）｜2 掌握（14 天后）
const yesterday = () => new Date(Date.now() - 86400e3).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10)

const resolveKey = k => {
  const [, type, a, b] = k.split(':')
  if (type === 'g') { const t = target(a), g = t?.gaps[+b]
    return g ? { label: g.requirement, sub: `${t.company} · ${L('追问', 'follow-up')}`, href: `#/g/${a}/${b}` } : null }
  if (type === 'dq') { const d = domOf(a), q = (d?.quiz || '').split('\n').filter(Boolean)[+b]
    return d && q ? { label: q, sub: `${d.name} · ${L('建模题', 'design question')}`, href: `#/d/${a}/${b}` } : null }
  if (type === 'n') { const n = (S.notes || []).find(x => x.id === a)
    return n ? { label: n.term, sub: L('概念笔记', 'Concept note'), href: `#/nr/${a}` } : null }
  if (type === 'ds') { const d = domOf(a), t = d?.outline?.[+b]
    return d && t ? { label: t.t, sub: `${d.name} · ${L('课程', 'course')}`, href: `#/ds/${a}/${b}` } : null }
  return null
}
const dueItems = () => Object.entries(S.practice?.items || {})
  .filter(([k, v]) => v.due && v.due <= today())
  .map(([k, v]) => ({ ...resolveKey(k), key: k, m: v.m, due: v.due }))
  .filter(x => x.label)
  .sort((a, b) => a.m - b.m || (a.due < b.due ? -1 : 1))
// 错题：模拟面试没答好的差距 + 自评为「还不会」的条目
const wrongItems = () => {
  const out = []
  for (const t of S.targets || []) t.gaps.forEach((g, i) => {
    const key = `g:${t.id}:${i}`
    if (g.failed > 0 || S.practice?.items[key]?.m === 0)
      out.push({ label: g.requirement, sub: `${t.company}${g.failed ? ` · ${L(`面试没答好 ×${g.failed}`, `missed ×${g.failed}`)}` : ''}`, href: `#/g/${t.id}/${i}` })
  })
  for (const d of S.domains || []) (d.quiz || '').split('\n').filter(Boolean).forEach((q, qi) => {
    if (S.practice?.items[`dq:${d.id}:${qi}`]?.m === 0)
      out.push({ label: q, sub: `${d.name} · ${L('建模题', 'design question')}`, href: `#/d/${d.id}/${qi}` })
  })
  for (const n of S.notes || []) if (S.practice?.items[`n:${n.id}`]?.m === 0)
    out.push({ label: n.term, sub: L('概念笔记', 'Concept note'), href: `#/nr/${n.id}` })
  return out
}
const weekDone = () => [...Array(7)].reduce((a, _, i) => a + (S.practice?.log?.[new Date(Date.now() - i * 86400e3).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10)] || 0), 0)

function recordPractice(key, m) {
  withSave(async () => {
    S.practice ??= { items: {}, log: {}, streak: 0, lastDay: '' }
    const P = S.practice
    P.items ??= {}; P.log ??= {}
    const it = P.items[key] ??= { m: 1, seen: 0 }
    it.m = m; it.seen++; it.last = new Date().toISOString()
    it.due = new Date(Date.now() + [1, 3, 14][m] * 86400e3).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 10)
    const td = today()
    if (P.lastDay !== td) { P.streak = P.lastDay === yesterday() ? (P.streak || 0) + 1 : 1; P.lastDay = td }
    P.log[td] = (P.log[td] || 0) + 1
    await save()
    route()
  })
}
const assess = key => { const m = S.practice?.items?.[key]?.m // 第 6 期 A5：按当前掌握态回显高亮（原来「掌握了」恒 .on 误导；未评过=三键全不亮）
  return `<div class=assess>${L('练完自评：', 'Self-rate:')}
<button class="chip ${m === 0 ? 'on' : ''}" onclick="recordPractice('${key}',0)">${L('还不会', "Don't know it")}</button>
<button class="chip ${m === 1 ? 'on' : ''}" onclick="recordPractice('${key}',1)">${L('有点模糊', 'Fuzzy')}</button>
<button class="chip ${m === 2 ? 'on' : ''}" onclick="recordPractice('${key}',2)">${L('掌握了', 'Got it')}</button></div>` }

// ---------- 概念笔记本 ----------
const noteOf = id => (S.notes || []).find(x => x.id === id)
const unmasteredNotes = () => (S.notes || []).filter(n => S.practice?.items[`n:${n.id}`]?.m !== 2)

const notesPage = () => {
  const ns = S.notes || []
  const nm = S.practice?.items ? Object.keys(S.practice.items).filter(k => k.startsWith('n:') && S.practice.items[k].m === 2).length : 0
  return `<h1>${L('笔记本', 'Notes')} <small>${L(`${ns.length} 条 · 已掌握 ${nm}`, `${ns.length} notes · ${nm} mastered`)}</small></h1>
${ns.length ? `<a class="btn primary wide" href="#/nr/${unmasteredNotes()[0]?.id || ns[0].id}">${L(`🃏 开始复习（剩 ${unmasteredNotes().length} 条）`, `🃏 Start review (${unmasteredNotes().length} left)`)}</a>` : emptyHTML('📒', L('笔记本还是空的', 'Your notebook is empty'), L('阅读课程或 AI 回答时，选中文字即可「讲解」或「记笔记」', 'While reading a course or AI answer, select text to "Explain" or "Save note"'), `#/practice|${L('去读一节课程', 'Go read a course')}`)}
${[...ns].reverse().map(n => `<div class="card">
<b>${esc(n.term)}</b> <small style="display:inline">${esc(n.src || '')}</small>
${n.note ? `<div class=md>${md(n.note)}</div>` : ''}
<details><summary>${L('讲解', 'Explanation')}</summary><div class=md>${md(n.explain || L('（还没生成讲解）', '(no explanation generated yet)'))}</div></details>
<details><summary>${L('批注', 'My annotation')}</summary><textarea id="nte-${n.id}" rows=3 placeholder="${esc(L('自己的话，写一遍记得更牢', 'In your own words — writing it once makes it stick'))}">${esc(n.note || '')}</textarea><button class="btn" onclick="saveNoteNote('${n.id}')">${L('保存批注', 'Save annotation')}</button></details>
<div class=chips><button class="chip" onclick="location.hash='#/nr/${n.id}'">${L('复习这条', 'Review this')}</button><button class="chip" onclick="delNote('${n.id}')">${L('删除', 'Delete')}</button></div>
</div>`).join('')}`
}

const noteReviewPage = id => {
  const n = noteOf(id)
  if (!n) return notesPage()
  const rest = unmasteredNotes()
  const next = rest.find(x => x.id !== id) || rest[0]
  return `${back('#/notes', L('笔记本', 'Notes'))}<h1>${L('🃏 概念闪卡', '🃏 Concept flashcards')}</h1>
<div id="nrswipe"><!-- 手势容器（第 4 期）：左滑下一张、上滑标不会；包裹视觉不动（普通 div，零样式） -->
<div class="card"><b class="nrterm">${esc(n.term)}</b><small>${esc(n.src || '')}</small></div>
<details><summary class="nrrev">${L('👆 心里过一遍，点这里看答案', '👆 Recall it mentally, then tap to reveal')}</summary><div class="card md">${md(n.explain || L('（这条笔记没有讲解，点下面生成）', '(no explanation for this note yet — generate below)'))}</div></details>
<div class=chips><button class="chip" onclick="genNoteExplain('${id}')">${L('生成讲解', 'Generate explanation')}</button>${next && next.id !== id ? `<button class="chip" onclick="location.hash='#/nr/${next.id}'">${L('下一张 →', 'Next →')}</button>` : ''}</div>
${assess(`n:${id}`)}
</div>
`
}

const genNoteExplain = id => withBusy('note:' + id, async () => {
  const n = noteOf(id)
  // 统一新快速档（2026-12-06-02）：旧内联短稿是最后一个 prompt 孤儿，复用 11-30 讲解质量单的 P.explain 重写稿；
  // 参数对齐 explainTerm 调用点（4096/0.4 快速档）。笔记无划词上下文 ctx——user 形状保持现状不造
  n.explain = await chat(P.explain,
    [{ role: 'user', content: `${L('概念', 'Concept')}: ${n.term}\n${L('来源', 'Source')}: ${n.src || ''}${projectsBlock()}` }],
    { max_tokens: 4096, temperature: 0.4 })
  await save()
  if (onPage('#/nr/' + id)) route() // L2 同页才重画
}, { doneHash: '#/nr/' + id }) // 讲解挂 n.explain：异页完成通知跳回复习卡即见

const saveNoteNote = id => withSave(async () => {
  noteOf(id).note = $(`#nte-${id}`).value.trim()
  await save()
  route()
})
function delNote(id) {
  if (!confirm(L('删除这条笔记？', 'Delete this note?'))) return
  withSave(async () => {
    S.notes = (S.notes || []).filter(x => x.id !== id)
    delete S.practice?.items[`n:${id}`]
    await save()
    location.hash = '#/notes'
  })
}

// ---------- 讲解历史：划词「讲解」每次生成的内容都自动记档 ----------
const historyPage = () => {
  const es = [...(S.explains || [])].reverse() // 新的排前面
  return `${back('#/me', L('我的', 'Me'))}<h1>${L('讲解历史', 'Explanation history')} <small>${L(`${es.length} 条`, `${es.length} records`)}</small></h1>
${es.map(e => `<details class="card hfold"><summary><b>${esc(e.term)}</b> <small>${esc(e.src || '')} · ${new Date(e.at).toLocaleString()}</small></summary>
<div class=md>${md(e.explain || '')}</div>
${deepHTML(e)}
${transHTML(e, `trExplain(this, '${e.id}')`)}
<div class=chips><button class="chip on" onclick="noteTerm(${esc(JSON.stringify(e.term))}, ${esc(JSON.stringify(e.deep || e.explain || ''))}, ${esc(JSON.stringify(e.src || ''))})">${L('📒 记到笔记', '📒 Save to notes')}</button></div></details>`).join('') || emptyHTML('📖', L('还没有讲解记录', 'No explanations yet'), L('阅读课程或 AI 回答时划词点「讲解」，每次都会记到这里', 'Select text while reading and tap "Explain" — every one is logged here'))}
${es.length ? `<div class=footer><button class=danger onclick="clearExplains()">${L('清空讲解历史', 'Clear explanation history')}</button></div>` : ''}`
}

function clearExplains() {
  if (!confirm(L('清空全部讲解历史？', 'Clear the entire explanation history?'))) return
  withSave(async () => { S.explains = []; await save(); route() })
}

// ---------- 继续学习（A+B）：最近阅读 + 滚动位置记忆 ----------
// localStorage 键 mianba.reading（与主题/语言同待遇**不进 state**——设备各记各的，不添 PUT 体）：
// 最近 5 条 {domId, secIdx, title, domName, at, scroll}，新的在后；同 dom+sec 去重——重进刷新时间并记 0，
// 离开该节时（route 前钩子 / visibilitychange）把当前 scrollY 写回。切 tab 丢阅读位置的痛点靠这份记忆兜回。
const READ_MAX = 5
const readList = () => { try { const a = JSON.parse(localStorage.getItem('mianba.reading') || '[]'); return Array.isArray(a) ? a : [] } catch { return [] } }
const writeList = a => { try { localStorage.setItem('mianba.reading', JSON.stringify(a)) } catch { /* 装满就算了 */ } }
let readingNow = null // 当前打开的小节 {domId, secIdx}：route 重画前对照它判「是否离开本节」
let pendScroll = null // 直达后待恢复的滚动：route 画到目标节（#seccard 出现）时消费——生成中的节等补画那次 route
let lastHash = null // 上次 route 实际画到的 hash（归一化空 hash 为 '#/'）：同页重画判据（2026-12-07-01）

function openReading(domId, secIdx) { // 进入小节：去重更新（移到末尾、at 刷新、scroll 归 0），超限挤掉最旧
  const d = domOf(domId), a = readList().filter(x => !(x.domId === domId && x.secIdx === secIdx))
  a.push({ domId, secIdx, title: d.outline[secIdx].t, domName: d.name, at: new Date().toISOString(), scroll: 0 })
  while (a.length > READ_MAX) a.shift()
  writeList(a)
  readingNow = { domId, secIdx }
}
function saveReadingScroll(clear) { // 离开/切走：把当前 scrollY 写回这条记录。visibilitychange 只写不清——回来接着滚，再离开还能再写
  if (!readingNow) return
  const a = readList()
  const r = a.find(x => x.domId === readingNow.domId && x.secIdx === readingNow.secIdx)
  if (r) { r.scroll = Math.max(0, Math.round(scrollY || 0)); writeList(a) }
  if (clear) readingNow = null
}
// 渲染前对账：领域/节已删（或存坏）的记录静默剔除，顺手写回清洁后的表
function pruneReading() {
  const raw = readList()
  const a = raw.filter(r => r && typeof r.domId === 'string' && Number.isInteger(r.secIdx)
    && typeof r.title === 'string' && domOf(r.domId)?.outline?.[r.secIdx])
  if (a.length !== raw.length) writeList(a)
  return a
}
const agoRead = at => {
  const min = Math.round((Date.now() - Date.parse(at)) / 60000)
  if (!Number.isFinite(min) || min < 1) return L('刚刚', 'just now')
  if (min < 60) return L(`${min} 分钟前`, `${min} min ago`)
  const h = Math.round(min / 60)
  if (h < 24) return L(`${h} 小时前`, `${h} h ago`)
  return L(`${Math.round(h / 24)} 天前`, `${Math.round(h / 24)} d ago`)
}
// hero 卡 + 「历史 ▾」最近 5 条（新的在前，当前这条置顶高亮）；无有效记录整卡不出
let rHistOpen = false // 历史列表展开态（二期键盘快捷键）：渲染跟随——G 跨页跳到练习页后保持展开
function readingHTML() {
  const list = pruneReading().slice(-READ_MAX).reverse()
  if (!list.length) return ''
  const [cur] = list
  return `<div class="card rdhero">
<button class="rgo" onclick="resumeReading(${esc(JSON.stringify(cur))})"><b>📖 ${L('继续学习', 'Continue reading')}：${esc(cur.title)}</b></button>
<div class="rmeta"><small>${esc(cur.domName)} · ${agoRead(cur.at)}</small><button id="rhistbtn" class="link" onclick="toggleRHist(this)">${L('历史', 'History')} ${rHistOpen ? '▴' : '▾'}</button></div>
<div id="rhist"${rHistOpen ? '' : ' hidden'}>${list.map((r, i) => `<button class="rrow${i === 0 ? ' cur' : ''}" onclick="resumeReading(${esc(JSON.stringify(r))})">${i === 0 ? `<span class="pill ok">${L('当前', 'Current')}</span>` : ''}<b>${esc(r.title)}</b><small>${esc(r.domName)} · ${agoRead(r.at)}</small></button>`).join('')}</div>
</div>`
}
function toggleRHist(btn) {
  rHistOpen = !rHistOpen
  syncRHist()
}
function syncRHist() { // 把 rHistOpen 落到当前 DOM（练习页在位时）；角标随开合换 ▾/▴
  const h = $('#rhist')
  if (h) h.hidden = !rHistOpen
  const b = $('#rhistbtn')
  if (b) b.textContent = L('历史', 'History') + (rHistOpen ? ' ▴' : ' ▾')
}
// 键盘快捷键（二期微单）：G/Ctrl+G 开关历史（不在练习页先跳练习页再展开）、展开时 1-5 直达、Esc 收；
// 输入态（input/textarea/contentEditable 聚焦）全豁免——打字零误触；无记录空态 G 无效不炸
document.addEventListener('keydown', e => {
  const t = e.target
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
  if (e.key === 'Escape') { // 2026-12-09-01：搜索浮层开着且焦点已不在输入框（上面豁免拦过）→ 先关层；否则收历史（现状）。两种都 preventDefault
    const q = $('#qsearch')
    if (q && !q.hidden) { e.preventDefault(); closeSearch() }
    else if ($('#sheet')?.classList.contains('show')) { e.preventDefault(); hideSheet() } // B5 延伸（2026-12-24-01）：sheet 在场 Esc 关（pin 期间沿用收起语义只清选区）；排 rHist 前——dialog 先于页内面板；上方输入态豁免不动（sheet 内无输入框，打字零误触）
    else if (rHistOpen) { e.preventDefault(); rHistOpen = false; syncRHist() }
    return
  }
  const k = String(e.key || '')
  if (k === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); openSearch(); return } // 快速搜索唤起（2026-12-08-01）；输入态已在上面临界返回——搜索框里「/」就是普通字符
  if (k.toLowerCase() === 'g' && !e.altKey) {
    if (!pruneReading().length) return // 空态：无记录 G 无效不炸
    e.preventDefault() // Ctrl/Cmd+G 兜底同效：浏览器占用键位（如「查找下一个」）不放行默认行为
    if (onPage('#/practice')) { rHistOpen = !rHistOpen; syncRHist() }
    else { rHistOpen = true; location.hash = '#/practice' } // 不在练习页：先跳，渲染跟随展开
    return
  }
  if (rHistOpen && !e.ctrlKey && !e.metaKey && !e.altKey && /^[1-5]$/.test(k)) { // 修饰键留给浏览器（Cmd+1 切标签页）
    const r = pruneReading().slice(-READ_MAX).reverse()[+k - 1]
    if (r) { rHistOpen = false; resumeReading(r) } // 直达后收起：回练习页回默认收起态
  }
})
// 直达并恢复滚动；领域/节已删：静默剔除该条回落练习首页（重画后 hero 少一条，无弹窗）
function resumeReading(rec) {
  if (!rec || !domOf(rec.domId)?.outline?.[rec.secIdx]) {
    if (rec) writeList(readList().filter(x => !(x.domId === rec.domId && x.secIdx === rec.secIdx)))
    route()
    return
  }
  pendScroll = { domId: rec.domId, secIdx: rec.secIdx, scroll: Math.max(0, Math.round(rec.scroll || 0)) }
  const h = `#/ds/${rec.domId}/${rec.secIdx}`
  if (location.hash === h) route() // 同 hash 防御（hero 只在练习页出现，正常不走这分支）
  else location.hash = h
}

// ---------- 全局快速搜索（2026-12-08-01）：144 节时代找东西摩擦的纯前端解（零后端零依赖） ----------
// 索引五类条目 {label, sub, hash, type}：领域、课程各节（#/ds）、目标岗位（#/t）、笔记（#/nr）、知识卡首行（#/d）。
// 每次打开重建——百条规模微秒级，S 增删改天然无缓存失效难题（即「惰性构建」之意）；过滤为小写包含匹配，
// 中文子串够用，不搞拼音/模糊。`/` 唤起（输入态豁免同 G 惯例）+ me 页入口；↑↓/Enter/Esc/点击全交互，移动端纯点选。
let qsRes = [], qsSel = 0 // 当前结果集（top 8）与选中行（Enter 与点击共用）
function buildIndex() {
  const out = []
  for (const d of S.domains || []) {
    const ol = d.outline || []
    out.push({ label: d.name, sub: ol.length ? L(`领域 · 课程 ${ol.length} 节`, `Domain · ${ol.length} sections`) : L('领域', 'Domain'), hash: '#/d/' + d.id, type: 'domain' })
    ol.forEach((x, i) => out.push({ label: `${i + 1}. ${x.t}`, sub: `${d.name} · ` + L('课程', 'course'), hash: `#/ds/${d.id}/${i}`, type: 'section' }))
  }
  for (const t of S.targets || [])
    out.push({ label: `${t.company} · ${t.role}`, sub: L('目标岗位', 'Target role'), hash: '#/t/' + t.id, type: 'target' })
  for (const n of S.notes || [])
    out.push({ label: n.term, sub: L('概念笔记', 'Concept note'), hash: '#/nr/' + n.id, type: 'note' })
  for (const d of S.domains || []) { // 知识卡首行：跳过标题行取第一段正文，截 60 字
    const first = String(d.facts || '').split('\n').map(x => x.trim()).find(x => x && !x.startsWith('#'))
    if (first) out.push({ label: first.replace(/^#+\s*/, '').slice(0, 60), sub: `${d.name} · ` + L('知识卡', 'knowledge card'), hash: '#/d/' + d.id, type: 'card' })
  }
  return out
}
let qsTrigger = null // 6e B5：打开时记触发元素（/ 键唤起=body 时为空），关闭时焦点回收
function openSearch() {
  if (!buildIndex().length) return // 索引空（无领域/目标/笔记/知识卡）：唤起无效不炸
  const el = $('#qsearch'), box = $('#qsbox')
  if (!el || !box) return
  const a = document.activeElement // 先记触发元素再动焦点（重开时旧值作废；焦点已在浮层内不算触发）
  qsTrigger = a && a !== document.body && !el.contains(a) ? a : null
  el.hidden = false
  el.setAttribute('aria-label', L('快速搜索', 'Quick search')) // B5：dialog 标签随语言（静态骨架由 applyLang 兜）
  box.value = ''
  box.placeholder = L('搜索：领域 / 课程节 / 目标 / 笔记 / 知识卡…', 'Search domains / sections / targets / notes / cards…')
  qsFilter()
  box.focus() // 移动端唤起键盘直接输；桌面 `/` 唤起即打字（6e 核实：2026-12-08-01 起既有行为，B5 沿用不另加）
}
function closeSearch() { // 关层 + B5 焦点回收触发元素：元素仍在 DOM 才回收；已随导航重画则自然回落 body（与旧行为一致）
  const el = $('#qsearch')
  if (el) el.hidden = true
  const back = qsTrigger
  qsTrigger = null
  if (back && back.isConnected) back.focus()
  else if (el && el.contains(document.activeElement)) document.activeElement.blur() // 无触发元素（/ 键 body 唤起）：不留焦点在已藏浮层内，回落 body
}
function qsFilter() { // input 事件实时过滤：label+sub 小写包含；空查询给前 8 条（可当速览目录用）
  const q = String($('#qsbox')?.value || '').trim().toLowerCase()
  const idx = buildIndex()
  qsRes = (!q ? idx : idx.filter(x => (x.label + ' ' + x.sub).toLowerCase().includes(q))).slice(0, 8)
  qsSel = 0
  qsPaint()
}
// 五类 16px 类型图标（§5-8）：领域=分层圆、节=文档行、目标=公文包、笔记=书签、知识卡=卡面
const QS_ICONS = {
  domain: '<circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="8" r="3.2"/>',
  section: '<path d="M3.5 2.5h9v11h-9z"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/>',
  target: '<rect x="2.5" y="4.5" width="8" height="8" rx="1.5"/><path d="M5 4.5V3h3v1.5M10.5 7.5h3v3h-3"/>',
  note: '<path d="M4 2.5h8v11l-4-2.5-4 2.5z"/>',
  card: '<rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M2.5 6.5h11"/>',
}
const qMark = (label, q) => { // 匹配片段 <mark> 高亮：小写定位、分段转义，不引入任意 HTML
  const at = q ? String(label).toLowerCase().indexOf(String(q).toLowerCase()) : -1
  return at < 0 || !q ? esc(label) : esc(label.slice(0, at)) + '<mark>' + esc(label.slice(at, at + q.length)) + '</mark>' + esc(label.slice(at + q.length))
}
function qsPaint() {
  const el = $('#qsres')
  if (!el) return
  const q = String($('#qsbox')?.value || '').trim()
  el.innerHTML = qsRes.length
    ? qsRes.map((r, i) => `<a class="qsrow${i === qsSel ? ' on' : ''}" href="${esc(r.hash)}" onclick="closeSearch()"><svg class="qsico" viewBox="0 0 16 16" aria-hidden="true">${QS_ICONS[r.type] || QS_ICONS.domain}</svg><span class="qsmain"><b>${qMark(r.label, q)}</b><small>${esc(r.sub)}</small></span></a>`).join('')
    : `<div class="qsrow none"><small>${L('无匹配结果', 'No matches')}</small></div>`
}
function qsGo(i) { // 键盘路径（Enter）直达并关浮层；结果行已真链化（href=r.hash+onclick 只关浮层），鼠标/触屏点行走默认导航
  const r = qsRes[i]
  closeSearch()
  if (r) location.hash = r.hash
}
function qsKey(e) { // 搜索框键盘：↑↓ 选择、Enter 直达、Esc 关；浮层在输入态豁免之外自成一体
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && qsRes.length) {
    e.preventDefault()
    qsSel = e.key === 'ArrowDown' ? Math.min(qsSel + 1, qsRes.length - 1) : Math.max(qsSel - 1, 0)
    qsPaint()
    $('#qsres')?.children?.[qsSel]?.scrollIntoView?.({ block: 'nearest' })
  } else if (e.key === 'Enter') { e.preventDefault(); qsGo(qsSel) }
  else if (e.key === 'Escape') { e.preventDefault(); closeSearch() }
}
function qsTrap(e) { // 6e B5 轻量 focus trap（零依赖）：Tab 在浮层内首尾循环——容器级 onkeydown（index.html），
  // 浮层可聚焦=输入框+结果真链（.qsrow.none 是 div 不可聚焦）；首尾各自环回、中间走自然序，Shift 方向对称
  if (e.key !== 'Tab') return
  const el = $('#qsearch')
  const f = [...el.querySelectorAll('input, a[href], button, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(x => !x.disabled)
  if (!f.length) return
  const cur = document.activeElement
  const atEdge = e.shiftKey ? (cur === f[0] || !el.contains(cur)) : (cur === f[f.length - 1] || !el.contains(cur))
  if (atEdge) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus() }
}

// 练习主页：数字带 + 语义色条列表 + 进度环领域卡 + 空态（UI 第 2 期 §5-1）
const ringHTML = (m, t) => { // SVG 进度环：掌握 m/共 t 节，环内 m/t（无课程不出环）
  if (!t) return ''
  const p = Math.round(m / t * 100), C = 2 * Math.PI * 15.9
  return `<svg class="ring" viewBox="0 0 36 36" role="img" aria-label="${p}%"><circle class="rbg" cx="18" cy="18" r="15.9"/><circle class="rfg" cx="18" cy="18" r="15.9" stroke-dasharray="${(p / 100 * C).toFixed(1)} ${C.toFixed(1)}"/><text x="18" y="21" text-anchor="middle">${m}/${t}</text></svg>`
}
const practicePage = () => {
  const due = dueItems(), wrong = wrongItems()
  const P = S.practice || {}
  const jump = id => `document.getElementById('${id}').scrollIntoView({block:'start'})` // 页内跳转（hash 路由下 #id 锚会误导航，故走 scrollIntoView）
  return `<h1>${L('练习', 'Practice')}</h1>
${readingHTML()}
<div class="statband">
  <button class="stat" onclick="${jump('rdue')}"><b class="${due.length ? 'hot' : ''}">${due.length}</b><small>${L('待复习', 'Due')}</small></button>
  <button class="stat" onclick="${jump('rwrong')}"><b class="${wrong.length ? 'hot' : ''}">${wrong.length}</b><small>${L('错题', 'Mistakes')}</small></button>
  <div class="stat"><b>${P.log?.[today()] || 0}</b><small>${L('今日已练', 'Done today')}</small></div>
  <div class="stat"><b>${P.streak || 0}<i>${L('天', 'd')}</i></b><small>${L('连续', 'Streak')}</small></div>
</div>
<h2 id="rdue">${L('今日待复习', 'Due today')} <small>${L('到期的知识点，不会的排前面', 'Due items, weakest first')}</small></h2>
${due.slice(0, 12).map(x => `<a class="row more bar-${x.m === 0 ? 'bad' : x.m === 1 ? 'warn' : 'ok'}" href="${x.href}"><b>${esc(x.label)}</b><small>${esc(x.sub)}</small></a>`).join('') || emptyHTML('☕', L('今天没有到期的复习', 'Nothing due today'), L('练下面的领域卡，或等每日一题', 'Practice a domain card below or wait for the daily question'), `#/domains|${L('去领域卡开始练习', 'Go practice a domain')}`)}
<h2 id="rwrong">${L('错题本', 'Mistakes')} <small>${L('面试没答好的和自评「还不会」的', 'Missed in mocks, or self-rated "not yet"')}</small></h2>
${wrong.slice(0, 12).map(x => `<a class="row more bar-bad" href="${x.href}"><b>${esc(x.label)}</b><small>${esc(x.sub)}</small></a>`).join('') || emptyHTML('🛡', L('还没有错题', 'No mistakes'), L('面试没答好的和自评「还不会」的都会收进来', 'Missed-in-mock and self-rated "not yet" items collect here'))}
<h2 id="sdom">${L('领域卡', 'Domain cards')} <small>${L(`本周共练 ${weekDone()} 次 · 概念笔记 ${S.notes?.length || 0} 条`, `${weekDone()} reps this week · ${S.notes?.length || 0} notes`)}</small></h2>
${(S.domains || []).map(d => { const ol = d.outline || []
  const m = ol.filter((_, i) => S.practice?.items[`ds:${d.id}:${i}`]?.m === 2).length
  const qn = (d.quiz || '').split('\n').filter(Boolean).length
  return `<a class="row more dcard" href="#/d/${d.id}">${ringHTML(m, ol.length)}<span class="dmain"><b>${esc(d.name)}</b><small>${ol.length ? L(`课程 ${m}/${ol.length} 节 · `, `Course ${m}/${ol.length} · `) : ''}${L(`${qn} 道建模题`, `${qn} design questions`)}</small></span></a>` }).join('') || emptyHTML('🗺', L('还没有领域卡', 'No domain cards yet'), L('到目标岗位页「从 JD 识别领域」后生成', "Generate from a target role's JD"), `#/d/new|${L('＋ 直接添加', '+ Add one now')}`)}
<a class="btn primary wide" href="#/d/new">${L('＋ 添加领域', '+ Add domain')}</a>`
}

// ---------- 领域建模 ----------
const domOf = id => S.domains?.find(x => x.id === id)
// 知识卡的「面试常见建模题」段抽出来当题库（到下一个 ## 为止，避免混入通用陷阱）；英文写法兼容旧数据
// （AI 输出跟随界面语言时期生成的标题，常见变体：Common Modeling Questions / modeling questions）
const quizOf = facts => { const seg = String(facts).split(/面试常见建模题|[Cc]ommon [Mm]odeling [Qq]uestions?|[Mm]odeling [Qq]uestions?/)[1]?.split('##')[0] || ''
  return seg.split('\n').map(x => x.trim()).filter(x => x.startsWith('- ')).map(x => x.slice(2)).join('\n') }

function detectDomains(tid) {
  withBusy('t:' + tid, async () => {
    const t = target(tid)
    const r = await chat('从下面的 JD 提取 3-6 个业务领域名（如：支付结算、订单履约、身份权限、库存调度、风控、数据同步、营销优惠）。每行一个，只写领域名，不要编号和解释。', [{ role: 'user', content: t.jd }])
    t.domains = r.split('\n').map(x => x.trim().replace(/^[-•\d.、]+\s*/, '')).filter(Boolean).slice(0, 6)
    await save()
    if (onPage('#/t/' + tid)) route() // L2 同页才重画
  }, { doneHash: '#/t/' + tid })
}

// 卡生成走不带锁的 genDomainCardInner：genDomainFromTarget 自己持 card:from 锁，内层再包一层会同键自拒
const genDomainCardInner = async (id) => {
  const d = domOf(id)
  d.facts = await chat(P.domainGen, [{ role: 'user', content: `领域：${d.name}${projectsBlock()}` }],
    { max_tokens: 24576, temperature: 0.4, reasoning_effort: 'high' })
  d.quiz = quizOf(d.facts)
  await save()
  if (onPage('#/d/' + id)) route() // 第 1 期已知缺口补上：同页完成重画领域页（快速概览/考我区立即可见）；异页不硬刷——重画会重置用户在别页的滚动与表单，走完成通知
}

const genDomainCard = id => withBusy('card:' + id, () => genDomainCardInner(id), { doneHash: '#/d/' + id })

const genDomainFromTarget = (tid, i) => { // key 挂目标槽位而非新领域 id：双击同一「生成知识卡」按钮两次命中同一把锁（每次 randomUUID 都不同，挂 id 挡不住）
  const t = target(tid), from = location.hash || '#/'
  const d = { id: crypto.randomUUID(), name: t.domains[i], facts: '', quiz: '', chat: [] } // 先建后锁：doneHash 可 upfront 指向结果页
  return withBusy(`card:from:${tid}:${i}`, async () => {
    S.domains ??= []
    S.domains.push(d)
    await save()
    await genDomainCardInner(d.id)
    if ((location.hash || '#/') === from) location.hash = '#/d/' + d.id // 同页照旧直达新领域页；已离开不拽人——通知「查看」可跳
  }, { doneHash: '#/d/' + d.id })
}

const addDomain = () => withSave(async () => {
  const name = $('#dname').value.trim()
  if (!name) return pageErr(L('领域名要填', 'Domain name is required'))
  S.domains ??= []
  const facts = $('#dfacts').value.trim()
  S.domains.push({ id: crypto.randomUUID(), name, facts, quiz: quizOf(facts), chat: [] })
  await save()
  location.hash = '#/domains'
})

const saveDomainFacts = id => withSave(async () => {
  const d = domOf(id)
  d.facts = $('#dfacts').value.trim()
  d.quiz = quizOf(d.facts)
  await save()
  route()
})

// ---------- 领域课程 ----------
const genOutline = id => withBusy('card:' + id, async () => { // facts/大纲/小节同域互斥（方案 key 粒度表）：同域并发生成会互踩 d.* 字段
  const d = domOf(id)
  const r = await askJSON(P.outlineGen, `领域：${d.name}${projectsBlock()}`)
  if (!Array.isArray(r.sections) || !r.sections.length) throw new Error(L('大纲格式不对，再试一次', 'Unexpected outline format, try again'))
  d.outline = r.sections.map(x => ({ t: String(x.t).slice(0, 40) }))
  await save()
  if (onPage('#/d/' + id)) route() // L2 同页才重画
}, { doneHash: '#/d/' + id }) // 大纲挂 d.outline：异页完成通知跳回领域页即见

const genSection = (id, i) => withBusy('card:' + id, async () => { // 同域互斥（同 genOutline）；不同节本可并行，但同域小节写的是同一个 d.sections——保守一把锁
  const d = domOf(id)
  const titles = d.outline.map((x, k) => `${k + 1}. ${x.t}`).join('\n')
  const content = await chat(P.sectionGen, [{ role: 'user', content: `领域：${d.name}\n\n课程大纲（当前要写第 ${i + 1} 节）：\n${titles}\n\n要写的节：${d.outline[i].t}${projectsBlock()}` }],
    { max_tokens: 24576, temperature: 0.4, reasoning_effort: 'high' })
  d.sections ??= {}
  d.sections[i] = { content, at: new Date().toISOString() }
  await save()
  if (onPage(`#/ds/${id}/${i}`)) route() // L2 同页才重画
}, { doneHash: `#/ds/${id}/${i}` }) // 小节挂 d.sections[i]：异页完成通知跳到该节页即见

function drillSection(id, i) {
  const d = domOf(id), sec = d.sections?.[i]
  if (!sec) return
  location.hash = '#/d/' + id
  askDrill(id, L(`就下面这节课程的内容出题考我：先出一道相关的题（设计或概念辨析），我答完后追问 2-3 层再点评。\n\n<本节内容>\n${sec.content}\n</本节内容>`, `Quiz me on this course section: pose one related question (design or concept discrimination), follow up 2-3 layers after I answer, then critique.\n\n<section>\n${sec.content}\n</section>`))
}

function askDrillSend(id) {
  const el = $('#answer'), text = el?.value.trim()
  if (!text) return
  const why = lockWhy('drill:' + id) // 先判后清：拒了（同题在答/满 3 并发）输入原样保留，字不丢
  if (why) return toast(why)
  el.value = ''; grow(el) // 发送即清空（去锁后防双击双条）：第二击读到空串自然无内容可发
  askDrill(id, text)
}
function askDrill(id, text) {
  withBusy('drill:' + id, async () => { // 对话流整域一把（方案 §2c：并发后到整组赋值 chat 会覆盖前者）
    const d = domOf(id)
    const messages = [...(d.chat || []), { role: 'user', content: text }]
    // codeBlock 在 withBusy 内 await：开关关闭/无 codemap 返回空串，prompt 形状不变
    const reply = await chat(P.drill(d, await codeBlock(d.name)), messages)
    domOf(id).chat = [...messages, { role: 'assistant', content: reply }]
    await save()
    if (onPage('#/d/' + id)) { // L2 同页才重画+滚到新消息；异页别重画别页，回看走通知
      route()
      $('#chat')?.lastElementChild?.previousElementSibling?.scrollIntoView({ block: 'start' })
    }
  }, { doneHash: '#/d/' + id }) // 对话流落 d.chat：异页完成通知跳回领域页即见
}
function clearDrill(id) {
  if (!confirm(L('清空这个领域的对话？', 'Clear the chat for this domain?'))) return
  withSave(async () => { domOf(id).chat = []; await save(); route() })
}

// 再点一次同一个标记就取消；标完只重画列表，当前位置不跳
async function markJob(id, s) {
  S.jobMarks ??= {}
  const on = S.jobMarks[id]?.s !== s
  if (on) S.jobMarks[id] = { s, at: bjNow() }
  else delete S.jobMarks[id]
  // 标 applied 同样是投递事实：反向同步到关联目标，仅当它还没有任何进度（stages 只追加不覆盖；取消标记不回滚）
  const t = on && s === 'applied' ? jobTarget({ id }) : null
  if (t && !t.stages?.length) t.stages = [{ s: 'applied', at: bjNow() }]
  const y = scrollY
  route()
  scrollTo(0, y)
  try { await save() } catch (e) { pageErr(L('保存失败：', 'Save failed: ') + e.message) }
}

// ---------- 行情：岗位库统计（单色横条，标签用文字色） ----------
const topN = (d, n) => (Array.isArray(d) ? d : Object.entries(d).map(([k, v]) => [k, Array.isArray(v) ? v.length : v])).sort((a, b) => b[1] - a[1]).slice(0, n)
const count = a => a.reduce((g, x) => (g[x] = (g[x] || 0) + 1, g), {})
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))] }
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const tiles = a => `<div class=tiles>${a.map(([k, v]) => `<div class="card tile"><small>${k}</small><b>${v}</b></div>`).join('')}</div>`
const bars = (rows, unit = '') => { const max = Math.max(...rows.map(r => r[1]), 1)
  return rows.map(([k, v]) => `<div class=mrow><span class=mlbl title="${esc(k)}">${esc(k)}</span><span class=mtrack><span class=mfill style="width:${Math.max(2, Math.round(v / max * 100))}%"></span></span><span class=mval>${v}${unit}</span></div>`).join('') }
const group = (m, key, val) => { const g = {}; for (const j of m) { const k = key(j) || L('其他', 'Other'); (g[k] ??= []).push(val(j)) } return g }

const marketPage = () => {
  if (J === null || J === false) return `${back('#/jobs', L('岗位', 'Jobs'))}<h1>${L('行情', 'Market')}</h1>${J === null ? loading() : emptyHTML('📡', L('没有岗位数据', 'No job data'))}`
  const m = J.filter(j => j.matched)
  if (!m.length) return `${back('#/')}<h1>${L('行情', 'Market')}</h1>${emptyHTML('📡', L('还没有符合条件的岗位', 'No matching jobs yet'))}`
  const pay = m.map(j => j.salary_max_k).filter(v => v != null)
  const nm = m.length - pay.length
  const bonus = m.map(j => (j.salary_desc || '').match(/·(\d+)薪/)?.[1]).filter(Boolean)
  const bonusMode = topN(count(bonus), 1)[0]?.[0]
  const expG = group(m, j => j.experience, j => j.salary_max_k)
  const expRows = Object.entries(expG).map(([k, v]) => [k, v.length, med(v.filter(x => x != null))]).sort((a, b) => b[1] - a[1])
  const skillG = group(m.flatMap(j => (j.skills || '').split(',').filter(Boolean).map(s => [s, j])), x => x[0], x => 1)
  const skillRows = topN(Object.entries(skillG).map(([k, v]) => [k, v.length]), 15).map(([k, n]) => [k, n])
  const areaRows = topN(Object.entries(group(m, j => [j.area, j.business_area].filter(Boolean).join('·'), () => 1)).map(([k, v]) => [k, v.length]), 8)
  return `${back('#/jobs', L('岗位', 'Jobs'))}<h1>${L('行情', 'Market')} <small>${L(`符合条件 ${m.length} 个岗位`, `${m.length} matching jobs`)}</small></h1>
${tiles([[L('薪资上限中位数', 'Median top salary'), med(pay) ? med(pay) + 'K' : '—'], [L('前 25%', 'Top 25%'), (pct(pay, .75) ?? '—') + (pct(pay, .75) ? 'K' : '')], [L('面议', 'Negotiable'), nm ? L(`${nm} 个`, `${nm} jobs`) : L('无', 'None')], [L('常见年终', 'Typical bonus'), bonusMode ? L(`·${bonusMode}薪`, `·${bonusMode} months`) : '—']])}
<h2>${L('薪资上限分布', 'Top-salary distribution')}</h2>
${bars([['40-50K', pay.filter(v => v < 50).length], ['50-60K', pay.filter(v => v >= 50 && v < 60).length], ['60-70K', pay.filter(v => v >= 60 && v < 70).length], ['70-80K', pay.filter(v => v >= 70 && v < 80).length], ['80K+', pay.filter(v => v >= 80).length]], L(' 个', ' jobs'))}
<h2>${L('经验要求', 'Experience required')} <small>${L('条后是薪资上限中位数', 'count followed by median top salary')}</small></h2>
${expRows.map(([k, n, md]) => `<div class=mrow><span class=mlbl>${esc(k)}</span><span class=mtrack><span class=mfill style="width:${Math.max(2, Math.round(n / expRows[0][1] * 100))}%"></span></span><span class=mval>${L(`${n} 个`, `${n} jobs`)}${md ? ' · ' + md + 'K' : ''}</span></div>`).join('')}
<h2>${L('技能要求 TOP15', 'Top 15 skills')} <small>${L('占符合条件岗位比例', 'share of matching jobs')}</small></h2>
${bars(skillRows.map(([k, n]) => [k, Math.round(n / m.length * 100) + '%']), '')}
<h2>${L('区域分布', 'Areas')}</h2>
${bars(areaRows, L(' 个', ' jobs'))}
<h2>${L('公司规模', 'Company size')}</h2>
${bars(topN(Object.entries(group(m, j => j.brand_scale, () => 1)).map(([k, v]) => [k, v.length]), 6), L(' 个', ' jobs'))}`
}

// ---------- 差距详情：概念讲解 + 回答思路 + 追问 ----------
// 当前打开的是哪条：每次都从 S 里现取，切回前台重新 load 后也不会写到旧对象上。
// 一次 hash 解析连 tid/gi 一起带回（第 1 期顺手项：genStudy/askGap 原来各自再 split 一次）——锁 key 与防串写共用
const curGap = () => { const [, , tid, gi] = location.hash.split('/'); return { tid, gi, t: target(tid), g: gapOf(tid, +gi) } }

const genStudy = (force = false) => {
  const c = curGap() // key、防串写、prompt 三用：发起时刻一次取齐
  return withBusy(`gap:${c.tid}:${c.gi}`, async () => { // 学习资料与问答同条互斥：同一条差距上两个写者必串
    const { t, g } = c
    if (!g || (g.study && !force)) return
    // 竞态修复（第 0 期）：完成时按 tid+i 现取——生成期间切到别的差距，结果不再写进「当前所在」的条目；
    // 目标/差距已删则丢弃结果并如实提示（原来误报「AI 返回格式不对」）
    const r = await askJSON(P.study, `${P.material(t)}\n\n<要求>${g.requirement}</要求>\n<简历证据>${g.evidence || '无'}</简历证据>\n<追问>${g.probe}</追问>`)
    const fresh = gapOf(c.tid, +c.gi)
    // L3：改 throw 走 withBusy 失败通道（2026-12-02-03）——异页红条替代全局 alert（与绿条同屏矛盾），同页 alert 语义原样
    if (!fresh) throw new Error(L('这条差距在生成期间被删除了，学习资料已丢弃', 'This requirement was deleted while generating — the study material was discarded'))
    if (!Array.isArray(r.concepts)) throw new Error(L('AI 返回格式不对，再试一次', 'AI returned an unexpected format, try again'))
    fresh.study = { concepts: r.concepts, approach: r.approach }
    await save()
    if (onPage(`#/g/${c.tid}/${c.gi}`)) route() // L2 同页才重画；切到别的差距页也不动它（结果在发起条上）
  }, { doneHash: `#/g/${c.tid}/${c.gi}` }) // 学习资料挂 g.study：异页完成通知跳回该条差距页即见
}

function askGap(q) {
  const fromBox = q === undefined // 无参调用=输入框发送；askConcept/askPreset 传预设文本，不动输入框
  const text = fromBox ? $('#answer')?.value.trim() : q
  if (!text) return
  const c = curGap() // 同 genStudy：一次解析，key+防串写+prompt 共用
  const why = lockWhy(`gap:${c.tid}:${c.gi}`) // 先判后清：拒了输入原样保留
  if (why) return toast(why)
  const el = fromBox ? $('#answer') : null
  if (el) { el.value = ''; grow(el) } // 发送即清空（去锁后防双击双条）：第二击读到空串自然无内容可发
  withBusy(`gap:${c.tid}:${c.gi}`, async () => {
    const { t, g } = c
    // 竞态修复同 genStudy：完成时按 id 现取——切到别的差距不串写；已删则丢弃并如实提示
    const messages = [...(g.chat || []), { role: 'user', content: text }]
    const reply = await chat(P.tutor(t, g), messages)
    const fresh = gapOf(c.tid, +c.gi)
    // L3 同 genStudy：throw 走失败通知通道
    if (!fresh) throw new Error(L('这一条在回答期间被删除了，回答已丢弃', 'This requirement was deleted while answering — the reply was discarded'))
    fresh.chat = [...messages, { role: 'assistant', content: reply }]
    await save()
    if (onPage(`#/g/${c.tid}/${c.gi}`)) { // L2 同页才重画+滚到新消息；异页别把用户正看的页滚走，回看走通知
      route()
      $('#chat')?.lastElementChild?.previousElementSibling?.scrollIntoView({ block: 'start' })
    }
  }, { doneHash: `#/g/${c.tid}/${c.gi}` }) // 回答落 g.chat：异页完成通知跳回该条差距页即见
}
const grow = el => { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 180) + 'px' }
const askConcept = k => askGap(L(`详细讲讲「${curGap().g.study.concepts[k].name}」：原理、和这道追问的关系、面试官常见的深挖点。`, `Explain "${curGap().g.study.concepts[k].name}" in depth: how it works, how it relates to this follow-up, and where interviewers typically dig deeper.`))
const askPreset = k => k === 2 ? $('#answer').focus() : askGap(ASKS()[k])

function clearGapChat() {
  if (!confirm(L('清空这一条的对话记录？', 'Clear the chat for this requirement?'))) return
  withSave(async () => {
    curGap().g.chat = []
    await save()
    route()
  })
}

// ---------- 模拟面试 ----------
let iv = null // { t, messages, review }

function startInterview(t) {
  const g = P.greeting()
  iv = { t, messages: [{ role: 'assistant', content: g }] }
  renderChat()
  speak(g)
}

// #8：EN 界面的开场白本身就是英文，再挂「译 EN」是无效操作——按内容等值判定（存档的旧会话同样适用，
// 中途从 ZH 切 EN 的会话开场白仍是中文，能对上译钮继续译）
const noTransEN = m => langState() === 'en' && m.content === P.greeting()

function renderChat() {
  const box = $('#chat')
  if (!box) return // 已离开面试页：不炸（回来 startInterview 会整场重置——类 4 语义第 3 期定，本期先静默收内存）
  box.innerHTML = iv.messages.map((m, i) =>
    `<div class="msg ${m.role === 'assistant' ? 'assistant md' : m.role}" ${m.role === 'assistant' ? `onclick="speak(iv.messages[${i}].content)"` : ''}>${m.role === 'assistant' ? md(m.content) + (noTransEN(m) ? '' : transHTML(m, `trIvMsg(this, ${i})`)) : esc(m.content)}</div>`).join('')
  $('#answer')?.scrollIntoView({ block: 'end' })
}

function sendAnswer() {
  const text = $('#answer').value.trim()
  if (!text) return
  const why = lockWhy('iv') // 沉浸单飞（决策 4）：上一问还在答或已满 3 并发——先判后清，输入不丢
  if (why) return toast(why)
  $('#answer').value = ''
  iv.messages.push({ role: 'user', content: text })
  renderChat()
  withBusy('iv', async () => {
    const reply = await chat(P.interviewer(iv.t), iv.messages)
    iv.messages.push({ role: 'assistant', content: reply })
    if ($('#chat')) { renderChat(); speak(reply) } // 已离开面试页：不重画不朗读（隔着页面突然出声=打扰），静默收进 iv 内存
  }, { doneHash: null }) // doneHash=null 关跳转：面试页 hash 回去会 startInterview 整场重置，通知只报完成不引跳
}

function endInterview() {
  if (iv.messages.length < 3) return pageErr(L('至少答一轮再结束', 'Answer at least one round before ending'))
  stopVoice()
  withBusy('iv', async () => { // 与 sendAnswer 同把锁：回答在途时结束会拿到不完整记录——拒绝并提示（原来静默无反馈）
    const transcript = iv.messages.map(m => (m.role === 'user' ? L('候选人', 'Candidate') : L('面试官', 'Interviewer')) + L('：', ': ') + m.content).join('\n')
    iv.review = await askJSON(P.review(iv.t), transcript)
    const ctl = $('#controls'), rev = $('#review')
    if (ctl) ctl.hidden = true
    if (rev) { // 已离开面试页：复盘只留 iv 内存（回来即重置，第 3 期定语义），别对 null 赋值炸掉
      rev.innerHTML = `<h2>${L('复盘', 'Debrief')}</h2>${reviewHTML(iv.review, true)}
<div class="raterow"><span>${L('自评这一轮后保存：', 'Rate this round to save:')}</span>${[1, 2, 3, 4, 5].map(n => `<button class="starbtn" onclick="saveSession(${n})" aria-label="${n}">${'★'.repeat(n)}</button>`).join('')}</div>
<button class=danger onclick="location.hash='#/t/${iv.t.id}'">${L('丢弃', 'Discard')}</button>`
      rev.scrollIntoView()
    }
  }, { doneHash: null }) // 同 sendAnswer：关跳转只报完成
}

const saveSession = rating => withSave(async () => {
  // 没答好的条目记一笔：g.failed 次数 + 最近时间，岗位页上会标「模拟没答好」，提示去重练
  const missed = String(txt(iv.review?.missed) || '').split('\n').map(x => x.trim()).filter(Boolean)
  for (const name of missed) {
    const g = iv.t.gaps.find(g => g.requirement === name)
    if (g) { g.failed = (g.failed || 0) + 1; g.failedAt = new Date().toISOString() }
  }
  target(iv.t.id).sessions.push({ id: crypto.randomUUID(), date: new Date().toISOString(), messages: iv.messages, review: iv.review, rating })
  await save()
  location.hash = '#/t/' + iv.t.id
})

// ---------- 语音：浏览器自带的识别和朗读 ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition
let rec = null

function speak(text) {
  speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  u.lang = voiceLang()
  speechSynthesis.speak(u)
}

function toggleMic() {
  if (rec) { rec.sendOnEnd = true; return rec.stop() } // 等最后一段结果到了再在 onend 里发送
  if (!SR) return pageErr(L('这个浏览器不支持语音识别，换 Safari / Chrome，或者直接打字', 'This browser does not support speech recognition — use Safari/Chrome, or just type'))
  speechSynthesis.cancel()
  const r = rec = new SR()
  r.lang = voiceLang()
  r.continuous = true
  r.interimResults = true
  const before = $('#answer').value
  r.onresult = e => { $('#answer').value = before + [...e.results].map(x => x[0].transcript).join('') }
  r.onerror = e => { if (!['aborted', 'no-speech'].includes(e.error)) pageErr(L('语音识别出错：', 'Speech recognition error: ') + e.error) }
  r.onend = () => {
    rec = null
    if ($('#mic')) $('#mic').textContent = L('🎙 语音回答', '🎙 Speak')
    if (r.sendOnEnd) sendAnswer()
  }
  r.start()
  $('#mic').textContent = L('⏹ 说完了', '⏹ Done')
}

function stopVoice() {
  if (rec) { rec.onend = null; rec.abort(); rec = null }
  speechSynthesis.cancel()
}

// ---------- 启动 ----------
addEventListener('hashchange', route)
// busybar 拖动（2026-12-01-06）：载入持久位置并按当前视口钳回；视口再变（旋转/分屏）也钳
loadBusyPos()
bindBusyDrag()
addEventListener('resize', () => { if (busyPos) setBusyPos(busyPos.l, busyPos.t); if ($('#jobs') && J) renderJobs() }) // 跨 900px 断点切双栏（第 4 期）
// 切回前台时拉一次最新状态，避免另一台设备改过的数据被这边旧数据覆盖。
// 只有首页重新渲染：其他页可能正填着表单（切出去复制 JD 再回来）
const onHome = () => !location.hash || location.hash === '#/'
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { saveReadingScroll(false); return } // 继续学习：切后台/整页刷新前先把阅读位置写回（只写不清——回来接着滚，再离开还能再写）
  // 回前台盲拉守卫（第 1 期重写）：在途 AI 任务或待写保存非空就跳过本次拉取——拉回来的整份 state
  // 会覆盖内存里还没落盘的变更（第 0 期 save 串行化的另一半）。等下一次回前台或手动刷新再对齐
  if (busyM.size || saveN > 0) return
  // 304（fresh=false）零重画：内容没变不重解析不 route；200 才在首页补一次渲染。jobs 走自己的新鲜期（下），互不搭车
  load().then(fresh => { if (fresh && onHome()) route() })
  // jobs 体积大且只读：新鲜期内（JOBS_FRESH_MIN，默认 10 分钟）不重复拉；state 小且怕覆盖，每次都拉。
  // 手动整页刷新不走这里（启动路径总是拉），不受限制。
  if (Date.now() - jobsAt > JOBS_FRESH_MIN * 60e3)
    loadJobs().then(() => { if (onHome()) route(); else renderJobs() })
})
// 先用缓存秒开，再拉最新覆盖（正填着表单就不动页面，切回来再刷新）
{
  const c = cache.read()?.d
  if (c?.state) { S = c.state; if (c.jobs) J = c.jobs; ready = true; route() }
}
load().then(() => {
  ready = true
  const editing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')
  if (!editing) route()
}).catch(e => {
  $('#app').innerHTML = `<div class=loading><span class=spin></span><small>${L('连不上服务器：', 'Cannot reach server: ')}${esc(e.message)}</small><button class=btn onclick="location.reload()">${L('重试', 'Retry')}</button></div>`
})
// 岗位数据单独拉，慢了也不挡首页
loadJobs().then(() => { if (onHome() || /^#\/(jobs|new\/|market)/.test(location.hash)) route() })
