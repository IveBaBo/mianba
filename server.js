// 面霸后端：静态文件 + 整份状态读写 + LLM 转发（OpenAI 兼容接口，默认智谱 GLM）。零依赖，Node 18+。
// 只监听 127.0.0.1，由 `tailscale serve` 提供 HTTPS，tailnet 外访问不到。
const http = require('http')
const zlib = require('zlib')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const PORT = process.env.PORT || 8787
const KEY = process.env.LLM_KEY
const LLM_URL = process.env.LLM_URL || 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions'
const LLM_MODEL = process.env.LLM_MODEL || 'glm-5.3'
const DATA = path.join(__dirname, 'data')
const STATE = path.join(DATA, 'state.json')
const PREV = [0, 1, 2].map(n => path.join(DATA, `state.prev${n + 1}.json`)) // PUT 前滚动备份的三代链，误写可手工恢复
const PUBLIC = path.join(__dirname, 'public')
const XUEXI = process.env.XUEXI_DIR || '/opt/xuexi' // xl 课程库镜像目录，不存在时该路径返回 404
const CODEMAP = process.env.CODEMAP_DIR || path.join(DATA, 'codemap') // 代码档案 digest 目录（Phase 0 产物），本地开发无此目录时 /api/codemap 一律 404
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' }

// 书籍知识卡注入（2026-12-14-02）：启动时载入 data/books/（index+manifest+文件数三方对账，卡库缺失/对不上
// 记日志降级为不注入，绝不炸服务）；chat() 里唯一一处调用 inject()——前端 chat()/askJSON()/直调全部经
// /api/chat 走到这，双链路共用同一注入函数。总开关 BOOK_INJECT=off（默认开），关闭后 prompt 与现状逐字一致。
// 翻译链豁免（2026-12-18-01）：P.trans 直调带 translate:true——纯翻译指令与 DIRECTIVE（引用+出处行）冲突，
// chat() 见标记跳过 inject、只豁免不改其他参数；总开关优先级不变（off=全关，含翻译）。
const BOOKS = require('./books')
const books = BOOKS.init()

fs.mkdirSync(DATA, { recursive: true })

// 客户端支持 gzip 且压缩有收益时压缩（手机走 tailnet 中继链路慢，1MB 的岗位列表压缩后只有 ~1/5）
// headers：调用方附加响应头（2026-12-04-01 ETag 走这里），gzip 头最后合入不与其冲突
const send = (req, res, code, body, type = 'application/json', headers = {}) => {
  const buf = Buffer.from(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  let payload = buf, extra = {}
  if (buf.length > 1024 && /gzip/.test(req.headers['accept-encoding'] || '')) {
    const gz = zlib.gzipSync(buf)
    if (gz.length < buf.length) { payload = gz; extra = { 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' } }
  }
  res.writeHead(code, { 'Content-Type': type, ...headers, ...extra })
  res.end(payload)
}

// state ETag（2026-12-04-01，P1-3'/N8：放量后 state 预计 650-800KB，手机每次切前台全量重拉要治）。
// 选内容 hash 而非递增 rev，理由：rev 需要跨重启持久——内存计数重启归零会拿旧 rev 对新内容误 304，
// 单独 rev 文件又与 state.json 开双写一致性的新口子；hash 挂在真实字节上，手工把 prev 滚回 state.json
// 的误写恢复路径天然对（内容即变 hash 即变）。PUT 路径零改动即得 bump 语义：内容一变 hash 即变；
// 同内容 PUT hash 不变是幂等而非缺陷（字节相同 304 语义仍正确），且前端保存成功即弃本地 ETag，
// 写后首拉本就不带条件、必 200。
const etagOf = buf => '"' + crypto.createHash('sha256').update(buf).digest('hex') + '"'
// If-None-Match 弱比较（GET 场景 RFC 允许）：列表拆逗号，逐项去空白、剥 W/ 前缀；* 匹配任意现存表示
const inmMatch = (inm, etag) => !!inm && inm.split(',').some(s => { const v = s.trim(); return v === '*' || v.replace(/^W\//, '') === etag })

// 请求体读取：超 5MB 直接 413 拒收（state 正常 <500KB，上限防失控上传把内存/磁盘打爆）；
// 非法 JSON 报 400。done 标记保证 fail 后 end 不再重复结算。
// 字节先在 Buffer 里累积、end 时一次性 toString('utf8')（P0 2026-12-05-02）：`s += c` 对每个
// TCP 分块单独隐式解码，跨分块的多字节字符被腰斩成 U+FFFD 烤进 state；上限同步改按字节累计
// （c.length），与「5MB」注释语义对齐——旧按解码后字符数计，纯 CJK 正文实际放行可达 ~15MB。
const BODY_MAX = 5 * 1024 * 1024
const readBody = req => new Promise((ok, fail) => {
  let chunks = [], size = 0, done = false
  req.on('data', c => {
    if (done) return
    chunks.push(c)
    size += c.length
    if (size > BODY_MAX) {
      done = true
      fail(Object.assign(new Error('请求体超过 5MB 上限 / request body exceeds the 5MB limit'), { status: 413 }))
      req.pause() // 停读但不 destroy：让 413 应答能完整送达，背压挡住余下数据
    }
  })
  req.on('end', () => {
    if (done) return
    done = true
    try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (e) { fail(Object.assign(new Error('请求体不是合法 JSON / request body is not valid JSON'), { status: 400 })) }
  })
  req.on('error', e => { if (!done) { done = true; fail(e) } })
})

// 生成参数由前端按场景传：生成类 max_tokens 24576（2026-11-28-03） + temperature 0.4 + reasoning_effort high，对话类走默认（2048/0.7/low）。
// 2026-11-22 服务器实测（coding 端点 + glm-5.3）：max_tokens 合法范围 [1,131072] 且被严格执行；思考 token 计入 max_tokens 预算；
// reasoning_effort low/high 均被接受且生效（low 时思考≈0）。thinking:{type:'disabled'} 已删：GLM-5.3 系列不支持关思考，字段在标准端点会直接 400。
async function chat({ system, messages, json, max_tokens, temperature, reasoning_effort, translate }) {
  if (!KEY) throw new Error('服务端没配 LLM_KEY / LLM_KEY not configured on server')
  const mt = Number(max_tokens), tp = Number(temperature)
  const effort = ['low', 'medium', 'high', 'max'].includes(reasoning_effort) ? reasoning_effort : ''
  const r = await fetch(LLM_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [{ role: 'system', content: translate ? system : BOOKS.inject(books, system, messages) }, ...messages], // translate（P.trans 直调标记）跳过注入——译文不带参考书目与出处行
      max_tokens: Number.isFinite(mt) && mt >= 1 ? Math.min(Math.round(mt), 24576) : 2048, // 端点上限 131072，应用侧 24K 封顶防误传（2026-11-28-03：high 思考计入预算，课程节实测思考 ~11.7K，16K 装不下）
      temperature: Number.isFinite(tp) ? Math.min(Math.max(tp, 0), 2) : 0.7,
      ...(effort && { reasoning_effort: effort }),
      ...(json && { response_format: { type: 'json_object' } }),
    }),
    // 长 max_tokens 的生成（思考模型 + 8K 输出）远超原 120s，随 token 量放宽、封顶 10 分钟（实测 8192 token 约 80s）
    signal: AbortSignal.timeout(Math.min(600_000, Math.max(120_000, 60_000 + (Number.isFinite(mt) ? mt : 2048) * 60))),
  })
  if (!r.ok) throw new Error(`LLM ${r.status}: ${await r.text()}`)
  const j = await r.json(), c = j.choices[0], u = j.usage || {}
  // chat 元数据日志（2026-11-28-01 教训：AI 静默坏 6 天就是零日志的锅）：finish_reason/usage/truncated，
  // 截断（length）当天就能从日志看见。只记元数据，正文/prompt/key 一律不落（红线）。
  console.log(`chat finish_reason=${c.finish_reason ?? '?'} prompt_tokens=${u.prompt_tokens ?? '?'} completion_tokens=${u.completion_tokens ?? '?'} reasoning_tokens=${u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? '?'} truncated=${c.finish_reason === 'length'}`)
  // finish_reason=length = 被 max_tokens 截断：带 truncated 让前端提示重试/分段，不再静默存半截
  return { content: c.message.content, ...(c.finish_reason === 'length' && { truncated: true }) }
}

// 岗位雷达：只读巡检程序写的 SQLite（JOBS_DB 指向它），没配就不提供
const JOBS_DB = process.env.JOBS_DB
let jobsDb
function jobsConn() {
  if (!JOBS_DB || !fs.existsSync(JOBS_DB)) return null
  if (!jobsDb) {
    const { DatabaseSync } = require('node:sqlite') // Node 22.11 要加 --experimental-sqlite
    jobsDb = new DatabaseSync(JOBS_DB)
    jobsDb.exec('PRAGMA query_only = ON') // 这个版本不认 readOnly 选项，在连接上禁止写入
  }
  return jobsDb
}
// 列表瘦身：只给前端列表/行情渲染用的短字段；jd、score_reason 长文本剔除（手机端每次切前台下整份列表的主犯），
// 有没有 jd 用一位 has_jd 带给前端决定要不要显示「按需拉详情」的折叠入口
const JOBS_LIST = `id, job_name, salary_desc, salary_max_k, brand_name, brand_scale, brand_stage, brand_industry,
  area, business_area, experience, degree, skills, boss_name, boss_title, url, matched, pushed,
  first_seen, seen_count, score, (jd IS NOT NULL AND jd != '') AS has_jd`
function listJobs() {
  const db = jobsConn()
  return db ? db.prepare(`SELECT ${JOBS_LIST} FROM jobs ORDER BY first_seen DESC`).all() : null
}
// 详情通道：/api/jobs?id= 按需取单条全字段（含 jd、score_reason 等），供展开 JD/建目标预填用
function getJob(id) {
  const db = jobsConn()
  return db ? db.prepare(`SELECT id, job_name, salary_desc, salary_max_k, brand_name, brand_scale, brand_stage, brand_industry,
    area, business_area, experience, degree, skills, welfare, boss_name, boss_title, url, query, matched, pushed,
    first_seen, last_seen, seen_count, jd, score, score_reason FROM jobs WHERE id = ?`).get(id) : null
}

http.createServer(async (req, res) => {
  const t0 = Date.now()
  try {
    const pathname = req.url.split('?')[0]
    const params = new URLSearchParams(req.url.split('?')[1] || '')
    if (pathname === '/api/state' && req.method === 'GET') {
      // 条件拉取（2026-12-04-01）：ETag=响应体字节的 sha256；If-None-Match 命中回 304 空体（不走 send()——
      // 304 无 body 不该有 Content-Type，也不进 gzip 分支）。ETag 基于 identity 字节：gzip 是传输层编码，
      // 自家 ETag 只与自家比较，跨编码不比。零 state 文件时对默认空 state 同样给 ETag（客户端语义一致）
      const buf = fs.existsSync(STATE) ? fs.readFileSync(STATE) : Buffer.from('{"resume":"","targets":[]}')
      const etag = etagOf(buf)
      if (inmMatch(req.headers['if-none-match'], etag)) return res.writeHead(304, { ETag: etag }).end()
      return send(req, res, 200, buf, 'application/json', { ETag: etag })
    }
    if (pathname === '/api/state' && req.method === 'PUT') {
      // ponytail: 整份覆盖、后写赢；一个人用够了，多端同时编辑才需要合并
      // 误写保护（P1-1'）：覆盖前把现行 state 滚动进 prev 三代备份（旧 prev1→prev2→prev3 淘汰），
      // 坏 JSON / 非 state 形状（缺 targets 数组）直接 400 拒绝，state 与 prev 链都不动。
      const state = await readBody(req)
      if (typeof state !== 'object' || state === null || Array.isArray(state) || !Array.isArray(state.targets))
        return send(req, res, 400, { error: 'state 必须是含 targets 数组的对象 / state must be an object with a targets array' })
      // 先写 .tmp 再轮转：stringify 失败时连 prev 链都不动；rename 全程原子，进程死在窗口期也只剩旧文件完好
      fs.writeFileSync(STATE + '.tmp', JSON.stringify(state))
      for (const [from, to] of [[PREV[1], PREV[2]], [PREV[0], PREV[1]], [STATE, PREV[0]]]) // prev2→prev3 淘汰最老，腾出 prev1 接现行 state
        if (fs.existsSync(from)) fs.renameSync(from, to)
      if (fs.existsSync(STATE)) fs.renameSync(STATE, PREV[0])
      fs.renameSync(STATE + '.tmp', STATE)
      return send(req, res, 200, { ok: true })
    }
    if (pathname === '/api/jobs' && req.method === 'GET') {
      // ?id=<id> 单条全字段（详情通道）；不带参数返回瘦身列表
      const one = params.get('id') ? getJob(params.get('id')) : listJobs()
      if (one === null) return send(req, res, 404, { error: '没配 JOBS_DB / JOBS_DB not configured' })
      return one ? send(req, res, 200, one) : send(req, res, 404, { error: '没有这个岗位 / job not found' })
    }
    if (pathname === '/api/chat' && req.method === 'POST') {
      return send(req, res, 200, await chat(await readBody(req)))
    }
    // 代码档案 digest 只读路由（2026-11-30-05）：只放行 .md/.json；防穿越照 /xuexi 写法
    // （decode 后 normalize 再剥掉打头的 ../ 组，join 回来必须仍以 CODEMAP 开头）；目录列表不开——
    // codemanifest.json 本身就是文件清单。digest 永不进 state、永不进 git（data/ 已双排除），
    // 合规反转 = 删掉 CODEMAP 目录即整体下线（kill switch）。
    if (pathname === '/api/codemap' || pathname.startsWith('/api/codemap/')) {
      let rel = ''
      try { rel = decodeURIComponent(pathname.replace(/^\/api\/codemap\/?/, '')) } catch (e) {}
      const cf = rel ? path.join(CODEMAP, path.normalize(rel).replace(/^(\.\.[/\\])+/, '')) : ''
      if (cf && cf.startsWith(CODEMAP) && ['.md', '.json'].includes(path.extname(cf)) && fs.existsSync(cf) && fs.statSync(cf).isFile())
        return send(req, res, 200, fs.readFileSync(cf), TYPES[path.extname(cf)])
      return send(req, res, 404, 'not found', 'text/plain')
    }
    // xl 课程库镜像：文件名含中文和空格，浏览器会百分号编码，要 decode 后再映射文件
    if (pathname === '/xuexi' || pathname.startsWith('/xuexi/')) {
      let rel = 'index.html'
      try { rel = decodeURIComponent(pathname.replace(/^\/xuexi\/?/, '')) || 'index.html' } catch (e) {}
      const xf = path.join(XUEXI, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''))
      if (xf.startsWith(XUEXI) && fs.existsSync(xf) && fs.statSync(xf).isFile())
        return send(req, res, 200, fs.readFileSync(xf), TYPES[path.extname(xf)] || 'application/octet-stream')
      return send(req, res, 404, 'not found', 'text/plain')
    }
    const file = path.join(PUBLIC, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''))
    const target = file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(PUBLIC, 'index.html')
    send(req, res, 200, fs.readFileSync(target), TYPES[path.extname(target)] || 'application/octet-stream')
  } catch (e) {
    send(req, res, e.status || 500, { error: e.message }) // readBody 的 413/400 带状态透传，其余仍 500
  } finally {
    // 请求日志：/api/* 每请求一行元数据（method/path/status/耗时），静态资源与 /xuexi 不记；
    // query 不落（防把用户数据带进日志），404/500 异常路径同样有行——status 就是为此。journald 自管轮转。
    if (req.url.startsWith('/api/'))
      console.log(`api ${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - t0}ms`)
  }
}).listen(PORT, '127.0.0.1', () => console.log(`mianba on http://127.0.0.1:${PORT}`))
