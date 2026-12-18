#!/usr/bin/env node
// 书籍知识卡注入测试（2026-12-14-02）：桩测（检索单测：命中/零命中/上限截断/权重/降级/开关）+
// 真链路形状测试（stub LLM 捕获发往 LLM 的 prompt：开关关=与 main 基线逐字一致、命中=恰追加 bookBlock）。
// 2026-12-18-01 扩展：翻译链豁免 e2e（E7-E9）——translate:true 标记跳过注入与基线逐字一致、
// 无标记同题照常注入、总开关优先级不变（关=含翻译全关）、标记不渗入 LLM 请求体。
// 卡片全部自造短样例（无任何真实书籍正文）；用 nvm 的 node ≥18 跑（本机默认 node 16 无 fetch）：
//   /Users/barry/.nvm/versions/node/v22.23.3/bin/node tools/books-test.js
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')
const NODE = '/Users/barry/.nvm/versions/node/v22.23.3/bin/node' // fetch/AbortSignal 需要 ≥18
const ROOT = path.join(__dirname, '..')
let pass = 0, fail = 0
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS', n) } else { fail++; console.log('FAIL', n, x ?? '') } }

// ---------- 自造样例卡库（5 卡 2 书；关键词刻意铺好命中/权重/截断用例） ----------
const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'mianba-books-fix-'))
const CARDS = {
  'ta/01-concept-one': { book: 'ta', book_title: '样例书甲', chapter: '第 1 章 章甲', concept: '概念甲', kws: ['样例概念甲', 'alpha', 'sample one'] },
  'ta/02-concept-two': { book: 'ta', book_title: '样例书甲', chapter: '第 2 章 章乙', concept: '概念乙', kws: ['样例概念乙', 'beta'] },
  'ta/03-concept-three': { book: 'ta', book_title: '样例书甲', chapter: '第 3 章 章丙', concept: '概念丙', kws: ['样例概念丙', 'gamma'] },
  'tb/04-concept-four': { book: 'tb', book_title: '样例书乙', chapter: '第 4 章 章丁', concept: '概念丁', kws: ['样例概念丁', 'delta'] },
  'tb/05-concept-five': { book: 'tb', book_title: '样例书乙', chapter: '第 5 章 章戊', concept: '概念戊', kws: ['样例概念戊', 'epsilon'] },
}
const cardMD = (m, i) => `# 《${m.book_title}》· ${m.chapter} — ${m.concept}

## 书中立场（结构化转述，非原句）
${m.concept}的立场转述样例 STANCE-${i}，自造文本。

## 关键原文（逐字摘录 ≥1 条，标章节/小节）
${m.chapter} · 小节${i}：
> This is a sample verbatim quote ${i}, not from any real book.

## 适用场景与边界
- 适用场景标记 SCENARIO-${i}：这一节不许出现在 bookBlock 里。

## 常见误用/反例
- 误用样例 MISUSE-${i}。

## 面试连接点
- 连接点样例 HOOK-${i}。
`
// D 阶段会删卡文件，E 阶段起真服务要完整卡库——造库做成可重跑的函数
const makeFix = dir => {
  const inv = {}, ci = {}
  for (const [cid, m] of Object.entries(CARDS)) {
    const slug = cid.split('/')[0], file = cid.split('/')[1] + '.md'
    fs.mkdirSync(path.join(dir, 'cards', slug), { recursive: true })
    fs.writeFileSync(path.join(dir, 'cards', slug, file), cardMD(m, slug.slice(1) + file.slice(0, 2)))
    ci[cid] = { book: slug, book_title: m.book_title, chapter: m.chapter, concept: m.concept, keywords: m.kws, card: `cards/${slug}/${file}` }
    for (const k of m.kws) (inv[k] ??= []).push(cid)
  }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ generated_at: 'test', cards: ci, keyword_index: inv }))
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ generated_at: 'test', cards_total: 5 }))
}
makeFix(FIX)

const books = require(path.join(ROOT, 'books.js'))

// ---------- A. 检索单测 ----------
const st = books.init(FIX)
ok('A1 init 就绪（5 卡）', !!st && Object.keys(st.cards).length === 5)
ok('A2 相关词命中对应卡', JSON.stringify(books.pick(st, '请讲讲样例概念甲的取舍')) === JSON.stringify(['ta/01-concept-one']))
ok('A3 英文关键词不分大小写', JSON.stringify(books.pick(st, 'How does ALPHA work here')) === JSON.stringify(['ta/01-concept-one']))
ok('A4 无关词零命中', books.pick(st, '请帮我写一分钟自我介绍，突出沟通能力').length === 0)
ok('A5 多命中截断至 3（同分按卡序）', JSON.stringify(books.pick(st, '样例概念甲 样例概念乙 样例概念丙 样例概念丁 样例概念戊')) === JSON.stringify(['ta/01-concept-one', 'ta/02-concept-two', 'ta/03-concept-three']))
ok('A6 权重优先于卡序（epsilon 7 字 > delta 5 字）', JSON.stringify(books.pick(st, 'delta epsilon')) === JSON.stringify(['tb/05-concept-five', 'tb/04-concept-four']))
ok('A7 卡 id 前缀也命中（包含匹配）', books.pick(st, '样例概念甲是什么意思呀').length === 1)
ok('A8 空上下文零命中', books.pick(st, '').length === 0)

// ---------- B. bookBlock 拼装 ----------
const rc = books.renderCard(cardMD(CARDS['ta/01-concept-one'], 'x'))
ok('B1 标题行=书名·章节—概念', rc.startsWith('《样例书甲》· 第 1 章 章甲 — 概念甲'), rc.slice(0, 60))
ok('B2 四节齐（立场/原文/误用/连接点）', ['书中立场：', '关键原文：', '常见误用：', '面试连接点：'].every(s => rc.includes(s)))
ok('B3 引文逐字保留', rc.includes('> This is a sample verbatim quote'), rc)
ok('B4 适用场景节被排除', !rc.includes('SCENARIO-'))
const blk = books.block(st, ['ta/01-concept-one'])
ok('B5 block 首尾界定符', blk.startsWith('\n\n<参考书目>\n') && blk.trimEnd().endsWith('</参考书目>'))
ok('B6 尾指令行在位（禁编造）', blk.includes('以上为参考书目观点。作答可引用并标注出处（书名+章节）；禁止编造卡片之外的引文'))
ok('B7 引用格式指令在位（前端 blockquote 呈现）', blk.includes('「——《书名》·章节」'))

// ---------- C. inject（双链路共用的唯一入口） ----------
const SYS = '你是面试辅导。'
const U = c => [{ role: 'user', content: c }]
ok('C1 零命中 → system 原样（逐字一致）', books.inject(st, SYS, U('今天聊聊自我介绍')) === SYS)
ok('C2 命中 → 恰在尾部追加 block', books.inject(st, SYS, U('样例概念甲怎么选型')).startsWith(SYS) && books.inject(st, SYS, U('样例概念甲怎么选型')).endsWith('</参考书目>'))
ok('C3 assistant 消息不参与匹配', books.inject(st, SYS, [{ role: 'assistant', content: '样例概念甲' }, { role: 'user', content: '好的' }]) === SYS)
ok('C4 system 非字符串原样返回', books.inject(st, null, U('样例概念甲')) === null)
try {
  process.env.BOOK_INJECT = 'off'
  ok('C5 总开关关 → 命中也不注入（逐字一致）', books.inject(st, SYS, U('样例概念甲怎么选型')) === SYS)
  process.env.BOOK_INJECT = '0'
  ok('C6 开关 0/false 同为关', books.inject(st, SYS, U('样例概念甲')) === SYS)
} finally { delete process.env.BOOK_INJECT }
ok('C7 开关缺省=开', !/^(0|off|false|no)$/i.test(process.env.BOOK_INJECT || '') && books.inject(st, SYS, U('样例概念甲')).endsWith('</参考书目>'))

// ---------- D. 降级与容错 ----------
ok('D1 卡库目录缺失 → null 不炸', books.init(path.join(FIX, 'nope')) === null)
fs.writeFileSync(path.join(FIX, 'manifest-bad.json'), JSON.stringify({ cards_total: 6 }))
const manOrig = fs.readFileSync(path.join(FIX, 'manifest.json'), 'utf8')
fs.copyFileSync(path.join(FIX, 'manifest-bad.json'), path.join(FIX, 'manifest.json'))
ok('D2 卡数对不上 manifest → null 降级', books.init(FIX) === null)
fs.writeFileSync(path.join(FIX, 'manifest.json'), manOrig)
ok('D3 修正后恢复', books.init(FIX) !== null)
fs.rmSync(path.join(FIX, 'cards/ta/01-concept-one.md'))
books._clearCache()
ok('D4 单卡文件丢失 → 跳过该卡、注入其余命中卡', (() => { const r = books.inject(st, SYS, U('样例概念甲和样例概念乙怎么选')); return r !== SYS && !r.includes('章甲') && r.includes('章乙') })())
fs.rmSync(path.join(FIX, 'cards/tb/04-concept-four.md'))
books._clearCache()
ok('D5 命中卡全丢失 → 不注入（原样）', books.inject(st, SYS, U('样例概念甲')) === SYS)

// ---------- E. 真链路形状（stub LLM 捕获 prompt；对照 main 基线逐字一致） ----------
;(async () => {
  const FIX2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mianba-books-e2e-fix-'))
  makeFix(FIX2) // D 阶段删过卡文件，E 阶段要完整卡库（起真服务走 init 三方对账）
  const captured = [] // stub LLM 收到的每个请求体
  const stub = http.createServer((rq, rs) => {
    let b = ''
    rq.on('data', c => { b += c }); rq.on('end', () => {
      captured.push(JSON.parse(b))
      rs.setHeader('content-type', 'application/json')
      rs.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
  })
  await new Promise(r => stub.listen(8781, '127.0.0.1', r))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mianba-books-e2e-'))
  fs.mkdirSync(path.join(tmp, 'base'))
  fs.writeFileSync(path.join(tmp, 'base/server.js'), require('child_process').execSync('git show main:server.js', { cwd: ROOT }).toString())
  fs.writeFileSync(path.join(tmp, 'base/books.js'), require('child_process').execSync('git show main:books.js', { cwd: ROOT }).toString()) // aae1476 起 main 的 server 依赖 ./books，基线目录要带上；目录里无 data/books → init 降级零注入，「main 基线」口径=12-14-02 的改前/开关关（逐字同）
  const spawnSrv = (cwd, port, extra = {}) => new Promise((okS, noS) => {
    const p = spawn(NODE, ['server.js'], { cwd, env: { ...process.env, PORT: String(port), LLM_KEY: 'test', LLM_URL: 'http://127.0.0.1:8781/v1', ...extra }, stdio: 'ignore' })
    const t = setTimeout(() => okS(p), 1200); p.on('error', e => { clearTimeout(t); noS(e) })
  })
  const BODY = sys => JSON.stringify({ system: sys, messages: [{ role: 'user', content: '样例概念甲 和 样例概念乙 怎么选型？给出取舍。' }], max_tokens: 100, temperature: 0.4, reasoning_effort: 'low' })
  const BODY2 = sys => JSON.stringify({ system: sys, messages: [{ role: 'user', content: '请帮我润色一段自我介绍，突出沟通与协作。' }], max_tokens: 100, temperature: 0.4, reasoning_effort: 'low' })
  // 翻译链豁免（2026-12-18-01）：P.trans 直调形状——同 BODY 命中题 + translate:true，其余字段一字不差
  const BODYT = sys => JSON.stringify({ system: sys, messages: [{ role: 'user', content: '样例概念甲 和 样例概念乙 怎么选型？给出取舍。' }], max_tokens: 100, temperature: 0.4, reasoning_effort: 'low', translate: true })
  const ask = async (port, body) => { const r = await fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); return r.json() }

  const pBase = await spawnSrv(path.join(tmp, 'base'), 8791)
  const pOn = await spawnSrv(ROOT, 8792, { BOOKS_DIR: FIX2 })
  const pOff = await spawnSrv(ROOT, 8793, { BOOKS_DIR: FIX2, BOOK_INJECT: 'off' })
  try {
    const j0 = await ask(8791, BODY('你是面试辅导。')), j1 = await ask(8793, BODY('你是面试辅导。')), j2 = await ask(8792, BODY('你是面试辅导。'))
    const j3 = await ask(8791, BODY2('你是简历顾问。')), j4 = await ask(8793, BODY2('你是简历顾问。')), j5 = await ask(8792, BODY2('你是简历顾问。'))
    // translate 标记：基线（main 不识此字段、天然逐字同无标记）× 开关关 × 开关开 三方对照
    const j6 = await ask(8791, BODYT('你是面试辅导。')), j7 = await ask(8793, BODYT('你是面试辅导。')), j8 = await ask(8792, BODYT('你是面试辅导。'))
    ok('E1 服务正常应答（stub 链路通）', j0.content === 'ok' && j2.content === 'ok' && j5.content === 'ok' && j8.content === 'ok')
    const [bHit, offHit, onHit, bMiss, offMiss, onMiss, bT, offT, onT] = captured.map(c => JSON.stringify(c))
    ok('E2 开关关 → 发往 LLM 的请求体与 main 基线逐字一致（命中题）', offHit === bHit)
    ok('E3 开关开+命中 → 恰在 system 尾部追加 <参考书目> block', onHit !== bHit && JSON.parse(onHit).messages[0].content.startsWith('你是面试辅导。\n\n<参考书目>') && JSON.parse(onHit).messages[0].content.endsWith('</参考书目>'))
    ok('E4 开关开+命中 → 请求体其余字段（model/max_tokens/…）与基线一致', (() => { const a = JSON.parse(bHit), b = JSON.parse(onHit); const a2 = { ...a, messages: null }, b2 = { ...b, messages: null }; const am = a.messages.slice(1), bm = b.messages.slice(1); return JSON.stringify(a2) === JSON.stringify(b2) && JSON.stringify(am) === JSON.stringify(bm) })())
    ok('E5 零命中题 → 开与关、与基线三方逐字一致', onMiss === bMiss && offMiss === bMiss)
    ok('E6 上限 3：命中题只注入 ≤3 卡（样例甲+乙两卡在 block 里）', ((JSON.parse(onHit).messages[0].content.match(/《样例书/g)) || []).length === 2)
    ok('E7 translate 标记 → 开关开也不注入：与 main 基线同题逐字一致（基线对未知字段本就忽略，bT===bHit 钉死）', onT === bT && bT === bHit)
    ok('E8 开关优先级不变（关=含翻译全关）且 translate 不渗入 LLM 请求体', offT === bT && !('translate' in JSON.parse(onT)))
    ok('E9 无标记同题照常注入——差异恰由 translate 标记引入', onT !== onHit)
  } finally {
    ;[pBase, pOn, pOff].forEach(p => p.kill()); stub.close()
    fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(FIX, { recursive: true, force: true }); fs.rmSync(FIX2, { recursive: true, force: true })
  }
  console.log(`\n${pass} pass, ${fail} fail`)
  process.exit(fail ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
