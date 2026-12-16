/**
 * dsh-memory-ripple（记忆涟漪）
 *
 * 每轮模型请求装配系统提示时，从本会话最后一条真实用户消息提取话题，
 * 以只读方式检索 dsh-memory 的可见记忆（不调 memory.search，避免污染命中/查询统计），
 * 挑出「未常驻、未失效、已审核」的相关条目，作为 system prompt 的动态 context
 * （memory:ripple）注入本轮上下文。
 *
 * 设计要点（借鉴 dsh-anchored-standard 的 context-gate / epoch 思路）：
 * - 挂在 system-prompt/assemble 统一注入路径上，不改 dsh-memory 本体、不改人格设定。
 * - 每轮重算、只带 top N，不给模型灌全库；常驻记忆仍由 dsh-memory 的 memory:recall 负责。
 * - 自己出错时 fail-open：返回原装配结果，绝不吞掉用户上下文。
 * - 注入内容是中性提示（"供参考，不是本轮指令"），不用命令式措辞。
 */
import { DEFAULTS, latestUserText, pickRelevant, renderRipple } from './core.js'

export const name = 'memory-ripple'
export const inject = ['memory']

const CONTEXT_NAME = 'memory:ripple'
const CONTEXT_ORDER = 51

function snapshotEvents(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    }
  } catch {
    // fall through to session.events
  }
  return Array.isArray(session?.events) ? session.events : []
}

function validateConfig(config) {
  const source = config === undefined ? {} : config
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new TypeError('memory-ripple: config must be an object')
  }
  const known = new Set(Object.keys(DEFAULTS))
  const unknown = Object.keys(source).filter((key) => !known.has(key))
  if (unknown.length > 0) {
    throw new TypeError(`memory-ripple: unknown config key(s) ${unknown.join(', ')}`)
  }
  const opts = { ...DEFAULTS, ...source }
  for (const key of ['enabled', 'excludeResident', 'excludeStale']) {
    if (typeof opts[key] !== 'boolean') throw new TypeError(`memory-ripple: ${key} must be a boolean`)
  }
  for (const key of ['maxItems', 'maxCharsPerItem', 'budgetChars', 'minQueryChars']) {
    if (!Number.isSafeInteger(opts[key]) || opts[key] < 0) {
      throw new TypeError(`memory-ripple: ${key} must be a non-negative safe integer`)
    }
  }
  if (typeof opts.minScore !== 'number' || Number.isNaN(opts.minScore)) {
    throw new TypeError('memory-ripple: minScore must be a number')
  }
  return opts
}

export function apply(ctx, config) {
  const opts = validateConfig(config)
  if (opts.enabled === false) return

  let warned = false
  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      ctx.logger?.warn?.(`memory-ripple: ${message}`)
    } catch {
      // logger unavailable — ignore
    }
  }

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      if (opts.enabled === false) return assembled
      const session = context?.agent?.session
      if (session === undefined) return assembled
      const query = latestUserText(snapshotEvents(session))
      if (query === '') return assembled

      const memory = ctx.get('memory')
      if (memory === undefined) return assembled
      const cwd = session?.header?.cwd ?? session?.meta?.cwd
      const records = await memory.list({ kind: 'fact', status: 'approved' }, cwd)
      const hits = pickRelevant(records, query, opts)
      const text = renderRipple(hits, opts)
      if (text === '') return assembled

      const entry = { name: CONTEXT_NAME, order: CONTEXT_ORDER, text }
      const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : []
      const nextContexts = contexts.some((item) => item.name === CONTEXT_NAME)
        ? contexts.map((item) => (item.name === CONTEXT_NAME ? entry : item))
        : [...contexts, entry]
      return { ...assembled, contexts: nextContexts }
    } catch (error) {
      // 插件自己的 bug 不能伤到会话：退回原装配结果（fail-open）。
      warnOnce(`assemble failed, keeping original prompt: ${String((error && error.message) || error)}`)
      return assembled
    }
  })
}
