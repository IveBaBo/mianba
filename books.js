// 面霸书籍知识卡注入（2026-12-14-02）：AI 调用前按上下文关键词命中 ≤3 张卡，拼成 bookBlock 追加进 system prompt，
// 让答题引经据典、出处可核验（卡库=data/books/，单 2026-12-14-01 产 53 卡）。零 npm 依赖（Node 内置），随 server.js 部署。
//
// 设计要点：
// - 注入点只有 server.js chat() 一处（/api/chat 唯一 LLM 出口）——前端 chat()/chatFull()/askJSON()/直调翻译
//   全走这条链，天然「双链路共用一个注入函数」，调用点零复制粘贴；
// - 检索 = 纯关键词包含匹配（中文原文、英文不分大小写），不上向量/嵌入，家用零依赖模式；
// - 卡库缺失/校验不过 → 记日志降级为不注入，绝不炸服务（卡库与代码分舱：data/ 在 gitignore 与 rsync 排除里）；
// - 总开关 BOOK_INJECT（默认开）：off/0/false/no 任一值关闭。关闭后 inject() 原样返回 system，
//   发往 LLM 的 prompt 与现状逐字一致——这是出问题时的生产退路（/etc/mianba.env 加一行 + systemctl restart mianba）。
const fs = require('fs')
const path = require('path')

const DEFAULT_DIR = process.env.BOOKS_DIR || path.join(__dirname, 'data', 'books')
const switchOff = () => /^(0|off|false|no)$/i.test(process.env.BOOK_INJECT || '')

const MAX_CARDS = 3 // 命中上限（防 prompt 膨胀，派单红线）
// 卡内拼进 prompt 的节（按卡内出现序输出）；「适用场景与边界」不上——保留最影响作答质量的四节，控制体积
const KEEP = ['书中立场', '关键原文', '常见误用', '面试连接点']
// block 尾指令行：前半句是派单原文（可引用+标注出处；禁止编造引文），后半句钉死引文的呈现格式——
// 「> 」引用块 + 「——《书名》·章节」出处行，前端 md() 现有 blockquote 样式直接渲染（零新解析器）
const DIRECTIVE = '以上为参考书目观点。作答可引用并标注出处（书名+章节）；禁止编造卡片之外的引文。引用书中原文时用「> 」引用块、紧跟一行出处「——《书名》·章节」。'

// 启动装载：index.json + manifest.json + 磁盘 .md 文件数三方对账（index 卡数 = manifest.cards_total = 实文件数）。
// 任一不对上/文件读不了 → console.warn 记日志、返回 null（全程降级为不注入）。服务器上卡库 53 卡；
// 本地开发仓里 data/books/ 不存在，走的就是这条降级路径——服务照起、AI 照答、只是不引书。
function init(dir = DEFAULT_DIR) {
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'))
    const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    const nIdx = Object.keys(idx.cards || {}).length
    let files = 0
    const cardsDir = path.join(dir, 'cards')
    if (fs.existsSync(cardsDir)) for (const slug of fs.readdirSync(cardsDir)) {
      const sub = path.join(cardsDir, slug)
      if (!fs.statSync(sub).isDirectory()) continue
      files += fs.readdirSync(sub).filter(f => f.endsWith('.md')).length
    }
    if (!nIdx || nIdx !== (man.cards_total ?? -1) || nIdx !== files) {
      console.warn(`books: 卡库校验不过（index ${nIdx} / manifest ${man.cards_total} / 磁盘 ${files}），降级为不注入`)
      return null
    }
    console.log(`books: 卡库就绪 ${nIdx} 卡 / ${Object.keys(idx.keyword_index || {}).length} 关键词（${dir}）`)
    return { dir, cards: idx.cards, kw: idx.keyword_index || {} }
  } catch (e) {
    console.warn(`books: 卡库缺失或不可读（${dir}：${e.code || e.message}），降级为不注入`)
    return null
  }
}

// 检索：上下文 ↔ keyword_index（关键词→[卡id]）包含匹配。上下文只取 user 消息——题面/领域名/用户提问/
// 候选人作答全在 user 侧（app.js 各调用点的 user content）；system 是指令模板，拿它匹配会让每次调用都命中。
// 打分：卡得分 = 命中关键词长度之和（越长越具体权重越高），同分按卡 id 字典序稳定（id 含书 slug+序号 = 卡序）。
// 英文关键词不分大小写（index 里中英混编）；关键词 <2 字不参与（与 index.json note 的「各≥2 字命中」口径一致）。
function pick(st, context) {
  const text = String(context || '')
  const low = text.toLowerCase()
  const score = new Map()
  for (const [kw, cids] of Object.entries(st.kw)) {
    if (!kw || kw.length < 2) continue
    const hit = /[\u0080-￿]/.test(kw) ? text.includes(kw) : low.includes(kw.toLowerCase())
    if (!hit) continue
    for (const cid of cids) score.set(cid, (score.get(cid) || 0) + kw.length)
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, MAX_CARDS).map(([cid]) => cid)
}

// 卡 md → 精简块：首行标题（# 《书名》· 章节 — 概念）+ KEEP 四节，正文逐字保留（关键原文里的 > 引文一行不动）。
// 「适用场景与边界」整节跳过。节标题匹配用首个（（/ 之前的骨架词（卡内标题带括号注记，如「## 书中立场（结构化转述，非原句）」）。
function renderCard(raw) {
  const lines = String(raw).split('\n')
  const title = (lines[0] || '').replace(/^#\s*/, '').trim()
  const secs = new Map()
  let cur = null
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+(.*)$/), key = m ? m[1].split(/[（(/]/)[0].trim() : null
    if (key != null) { cur = key; secs.set(cur, []) }
    else if (cur) secs.get(cur).push(lines[i])
  }
  const body = KEEP.filter(k => secs.has(k) && secs.get(k).join('').trim())
    .map(k => `${k}：\n${secs.get(k).join('\n').trim()}`).join('\n')
  return body ? `${title}\n${body}` : title
}

// 卡片文件懒读 + 内存缓存（53 卡全量也就 ~100KB，但懒读让 init 不因单卡坏文件整舱报废）。
// 读不到的卡：warn 一次、按缺卡跳过；命中卡全部读不到则不注入。
const cardCache = new Map()
function cardText(st, cid) {
  if (cardCache.has(cid)) return cardCache.get(cid)
  const meta = st.cards[cid]
  let out = ''
  if (meta?.card) {
    try { out = renderCard(fs.readFileSync(path.join(st.dir, meta.card), 'utf8')) }
    catch (e) { console.warn(`books: 卡片读不到，跳过（${cid}：${e.code || e.message}）`) }
  }
  cardCache.set(cid, out)
  return out
}

function block(st, cids) {
  const cards = cids.map(cid => cardText(st, cid)).filter(Boolean)
  if (!cards.length) return ''
  return `\n\n<参考书目>\n${cards.join('\n\n')}\n${DIRECTIVE}\n</参考书目>`
}

// 注入入口（chat()/askJSON() 双链路共用，服务端唯一调用点）：
// 开关关 / 卡库未就绪 / 上下文为空 / 零命中 / 命中卡全读不到 → 原样返回 system（与现状逐字一致）。
function inject(st, system, messages) {
  if (switchOff() || !st || typeof system !== 'string') return system
  const ctx = (Array.isArray(messages) ? messages : [])
    .filter(m => m && m.role === 'user').map(m => String(m.content ?? '')).join('\n')
  if (!ctx) return system
  const b = block(st, pick(st, ctx))
  return b ? system + b : system
}

module.exports = { init, inject, pick, block, renderCard, DIRECTIVE, MAX_CARDS, _clearCache: () => cardCache.clear() }
