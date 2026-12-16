import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { extractText, latestUserText, pickRelevant, renderRipple, candidatePool, bm25FieldScores } from '../lib/core.js'

const bm25 = { bm25FieldScores }

const NOW = Date.now()

function rec(over = {}) {
  return {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    namespace: 'global',
    status: 'approved',
    injected: false,
    quarantined: false,
    kind: 'fact',
    content: '默认用 pnpm，不用 npm',
    keywords: ['pnpm', '包管理'],
    updatedAt: NOW,
    ...over,
  }
}

test('extractText 只取 text 块', () => {
  assert.equal(extractText([{ type: 'text', text: '你好' }, { type: 'image', url: 'x' }]), '你好')
  assert.equal(extractText(' 纯文本 '), '纯文本')
})

test('latestUserText 倒查最后一条真实用户消息', () => {
  const events = [
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最早的问题' }] } },
    { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'plugin', plugin: 'x' }, content: [{ type: 'text', text: '插件注入' }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最新问题' }] } },
    { type: 'user/message', data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '上下文快照' }] } },
  ]
  assert.equal(latestUserText(events), '最新问题')
  assert.equal(latestUserText([]), '')
})

test('candidatePool 排除常驻/失效/隔离/非审核/模板', () => {
  const pool = candidatePool([
    rec({ id: '1' }),
    rec({ id: '2', injected: true }),
    rec({ id: '3', stale: true }),
    rec({ id: '4', quarantined: true }),
    rec({ id: '5', status: 'suggested' }),
    rec({ id: '6', kind: 'prompt' }),
  ])
  assert.deepEqual(pool.map((r) => r.id), ['1'])
})

test('pickRelevant 按相关性排序并取前 N、过滤常驻', () => {
  const records = [
    rec({ id: 'a', content: 'pnpm 工作区里用 pnpm -r test', keywords: ['pnpm'] }),
    rec({ id: 'b', content: '天气真好，出去散步', keywords: ['天气'] }),
    rec({ id: 'c', content: '已经常驻的 pnpm 记忆', keywords: ['pnpm'], injected: true }),
    rec({ id: 'd', content: 'pnpm 的旧记录，已失效', keywords: ['pnpm'], stale: true }),
  ]
  const hits = pickRelevant(records, '用 pnpm 做包管理', { maxItems: 3 }, bm25.bm25FieldScores)
  assert.deepEqual(hits.map((h) => h.record.id), ['a'])
})

test('pickRelevant 过多时按分数截断', () => {
  const records = Array.from({ length: 5 }, (_, i) => rec({ id: String(i), content: `pnpm 记录 ${i}` }))
  const hits = pickRelevant(records, 'pnpm', { maxItems: 2 }, bm25.bm25FieldScores)
  assert.equal(hits.length, 2)
})

test('renderRipple 预算截断、空命中返回空串', () => {
  const record = rec({ content: 'x'.repeat(500) })
  const text = renderRipple([{ record, score: 1 }], { maxCharsPerItem: 100, budgetChars: 300 })
  assert.ok(text.includes('记忆涟漪'))
  assert.ok(text.length <= 400)
  assert.equal(renderRipple([], {}), '')
})

test('只读验证：对真实记忆库的查询能召回相关条目（不写回）', async () => {
  const raw = JSON.parse(readFileSync('/root/.dsh/storages/memory.json', 'utf8'))
  const records = Object.entries(raw.tables?.blocks ?? {}).map(([id, r]) => ({ id, ...r }))
  const hits = pickRelevant(records, '新模型 注意力 涣散 记忆 插件', { maxItems: 3 }, bm25.bm25FieldScores)
  assert.ok(hits.length > 0, '真实库应能召回至少一条')
})
