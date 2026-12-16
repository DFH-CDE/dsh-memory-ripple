import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

function makeCtx(memory) {
  const handlers = {}
  return {
    logger: { warn() {} },
    on(event, fn) { handlers[event] = fn },
    get(name) { return name === 'memory' ? memory : undefined },
    handlers,
  }
}

function userSession(text) {
  return {
    header: { cwd: '/root/20261201' },
    snapshotEvents() {
      return [{
        type: 'user/message',
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      }]
    },
  }
}

test('apply 注册 assemble 钩子并注入 memory:ripple', async () => {
  const records = [
    { id: 'mem-0001', namespace: 'global', status: 'approved', injected: false, kind: 'fact', content: '这个项目用 pnpm 管包', keywords: ['pnpm'], updatedAt: Date.now() },
    { id: 'mem-0002', namespace: 'global', status: 'approved', injected: true, kind: 'fact', content: '已常驻的 pnpm 记忆', keywords: ['pnpm'], updatedAt: Date.now() },
  ]
  const memory = { async list(filter, cwd) { assert.equal(filter.kind, 'fact'); assert.equal(cwd, '/root/20261201'); return records } }
  const ctx = makeCtx(memory)
  apply(ctx, { maxItems: 2 })
  const handler = ctx.handlers['system-prompt/assemble']
  assert.equal(typeof handler, 'function')
  const assembled = await handler({}, { agent: { session: userSession('这个项目用 pnpm 吗') } }, async () => ({ sections: [], contexts: [] }))
  const ripple = assembled.contexts.find((c) => c.name === 'memory:ripple')
  assert.ok(ripple, '应新增 memory:ripple context')
  assert.match(ripple.text, /记忆涟漪/)
  assert.match(ripple.text, /pnpm/)
  assert.ok(!ripple.text.includes('已常驻'), '常驻条目不应重复注入')
})

test('memory 读取失败时 fail-open 返回原装配', async () => {
  const memory = { async list() { throw new Error('boom') } }
  const ctx = makeCtx(memory)
  apply(ctx, {})
  const original = { sections: [], contexts: [] }
  const assembled = await ctx.handlers['system-prompt/assemble']({}, { agent: { session: userSession('pnpm') } }, async () => original)
  assert.deepEqual(assembled, original)
})

test('没有用户消息时不注入', async () => {
  const memory = { async list() { throw new Error('不应调用') } }
  const ctx = makeCtx(memory)
  apply(ctx, {})
  const original = { sections: [], contexts: [] }
  const session = { header: { cwd: '/x' }, snapshotEvents: () => [] }
  const assembled = await ctx.handlers['system-prompt/assemble']({}, { agent: { session } }, async () => original)
  assert.deepEqual(assembled, original)
})

test('enabled=false 时不注册钩子', () => {
  const ctx = makeCtx({})
  apply(ctx, { enabled: false })
  assert.equal(ctx.handlers['system-prompt/assemble'], undefined)
})
