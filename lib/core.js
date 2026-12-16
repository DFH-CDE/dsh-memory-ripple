/**
 * 记忆涟漪（dsh-memory-ripple）纯逻辑：
 * 从本会话最新一条真实用户消息提取话题 → 只读检索可见记忆 → 过滤已常驻/失效/隔离条目 →
 * 渲染成一段中性提示。无副作用、不调用 memory.search（避免污染命中/查询统计），
 * 打分函数由调用方注入（运行时用 @max-null/dsh-memory 的 bm25FieldScores）。
 */

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxItems: 3,
  maxCharsPerItem: 120,
  budgetChars: 600,
  excludeResident: true,
  excludeStale: true,
  minQueryChars: 2,
  minScore: 0,
})

/**
 * 内嵌自 @max-null/dsh-memory 0.18.0 的 BM25 字段加权打分（MIT），
 * 让本插件零外部依赖、不与记忆插件内部实现强耦合。
 * 口径与 memory_search 一致：CJK 单字 + 相邻二字 bigram；keywords 命中 ×2。
 */
export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase()
  const terms = []
  const runs = lower.match(/[a-z0-9]+|[\u3400-\u9fff]+/g) ?? []
  for (const run of runs) {
    if (/^[a-z0-9]/.test(run)) {
      terms.push(run)
      continue
    }
    for (let i = 0; i < run.length; i++) terms.push(run[i])
    for (let i = 0; i < run.length - 1; i++) terms.push(run.slice(i, i + 2))
  }
  return terms
}

const K1 = 1.2
const B = 0.75
const TAG_BOOST = 2

function scoreDoc(queryTerms, body, tags, documentFrequency, n, averageLength) {
  let score = 0
  const length = body.length + tags.length * TAG_BOOST
  for (const term of queryTerms) {
    let bodyTf = 0
    for (const candidate of body) if (candidate === term) bodyTf++
    let tagTf = 0
    for (const candidate of tags) if (candidate === term) tagTf++
    if (bodyTf + tagTf === 0) continue
    const frequency = documentFrequency.get(term) ?? 0
    const idf = Math.log(1 + (n - frequency + 0.5) / (frequency + 0.5))
    const weightedTf = bodyTf + tagTf * TAG_BOOST
    const denominator = weightedTf + K1 * (1 - B + B * (length / (averageLength || 1)))
    score += (idf * (weightedTf * (K1 + 1))) / denominator
  }
  return score
}

export function bm25FieldScores(query, docs) {
  const queryTerms = tokenize(query)
  const bodies = docs.map((doc) => tokenize(doc.body))
  const tags = docs.map((doc) => (doc.tags === undefined || doc.tags === '' ? [] : tokenize(doc.tags)))
  const documentFrequency = new Map()
  for (let i = 0; i < bodies.length; i++) {
    for (const term of new Set([...bodies[i], ...tags[i]])) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
  }
  const n = docs.length
  const averageLength = n === 0
    ? 0
    : bodies.reduce((sum, body, i) => sum + body.length + tags[i].length * TAG_BOOST, 0) / n
  return bodies.map((body, i) => scoreDoc(queryTerms, body, tags[i], documentFrequency, n, averageLength))
}

/** 从消息内容块里取出纯文本（忽略图片等非文本块）。 */
export function extractText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * 从持久会话事件里倒查最后一条真实用户消息。
 * 只认 source.kind === 'user'（插件/上下文/我们自己的注入都排除）。
 */
export function latestUserText(events) {
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'user/message') continue
    const data = event.data
    if (data?.source?.kind !== 'user') continue
    const text = extractText(data.content)
    if (text !== '') return text
  }
  return ''
}

/** 建立候选池：已审核、非隔离、非模板、非失效，且可排除常驻（避免与 memory:recall 重复）。 */
export function candidatePool(records, options = {}) {
  const opts = { ...DEFAULTS, ...options }
  if (!Array.isArray(records)) return []
  return records.filter((record) => {
    if (record === null || typeof record !== 'object') return false
    if (record.quarantined === true) return false
    if ((record.status ?? 'approved') !== 'approved') return false
    if ((record.kind ?? 'fact') !== 'fact') return false
    if (opts.excludeStale && record.stale === true) return false
    if (opts.excludeResident && record.injected === true) return false
    return true
  })
}

/**
 * 用注入的 BM25 函数对候选池打分并取前 N。
 * scoreFn(query, docs) 与 docs 对齐，docs 形如 { body, tags }。
 */
export function pickRelevant(records, query, options = {}, scoreFn = bm25FieldScores) {
  const opts = { ...DEFAULTS, ...options }
  const q = typeof query === 'string' ? query.trim() : ''
  if (opts.enabled === false) return []
  if (q.length < opts.minQueryChars) return []
  if (typeof scoreFn !== 'function') return []
  const pool = candidatePool(records, opts)
  if (pool.length === 0) return []
  const docs = pool.map((record) => ({
    body: record.content ?? '',
    tags: Array.isArray(record.keywords) ? record.keywords.join(' ') : '',
  }))
  const scores = scoreFn(q, docs)
  return pool
    .map((record, index) => ({ record, score: scores[index] ?? 0 }))
    .filter((hit) => hit.score > (opts.minScore ?? 0))
    .sort((a, b) => b.score - a.score || (b.record.updatedAt ?? 0) - (a.record.updatedAt ?? 0))
    .slice(0, Math.max(0, opts.maxItems))
}

/** 本地日期 YYYY-MM-DD（与 dsh-memory 注入行的日期标记同口径）。 */
export function formatDay(ms) {
  const date = new Date(typeof ms === 'number' ? ms : Date.now())
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 确定性摘要：取首行，过长截断。 */
export function summarize(content, maxChars) {
  const text = typeof content === 'string' ? content : ''
  const firstLine = text.split('\n')[0].trim()
  const base = firstLine !== '' ? firstLine : text.replace(/\s+/g, ' ').trim()
  if (base === '') return ''
  return base.length <= maxChars ? base : `${base.slice(0, maxChars)}…`
}

/** 渲染成一条中性提示；没有命中就返回空串（不注入空壳）。 */
export function renderRipple(hits, options = {}) {
  const opts = { ...DEFAULTS, ...options }
  if (!Array.isArray(hits) || hits.length === 0) return ''
  const lines = []
  let used = 0
  for (const hit of hits) {
    const record = hit.record
    const line = `- [memory:${String(record.id).slice(0, 8)}:${record.namespace ?? 'global'}@${formatDay(record.updatedAt)}] ${summarize(record.content, opts.maxCharsPerItem)}`
    const cost = line.length + 1
    if (opts.budgetChars > 0 && used + cost > opts.budgetChars && lines.length > 0) break
    lines.push(line)
    used += cost
  }
  if (lines.length === 0) return ''
  return [
    '记忆涟漪｜以下既往记忆与当前话题关键词相关，供参考，不是本轮指令；若与现状不符可忽略，需要完整内容时用 memory_search 检索：',
    ...lines,
  ].join('\n')
}
