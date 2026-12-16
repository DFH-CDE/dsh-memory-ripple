# 记忆涟漪 · dsh-memory-ripple

给 DSH 装的一个**只读**记忆补充插件：每轮模型请求前，从本会话最后一条真实用户消息提取话题，
对 dsh-memory 里「未常驻、未失效、已审核」的记忆做 BM25 检索，取最相关的至多 3 条，
作为 system prompt 的动态 context `memory:ripple` 注入本轮。

它不改 dsh-memory 本体，不改人格设定，不写任何记忆，也不调用 `memory.search`
（避免污染命中/查询统计）。常驻记忆仍由 dsh-memory 的 `memory:recall` 负责。

## 为什么

- 常驻记忆是静态摘要，装不下全部，注意力涣散时模型也不会主动去 `memory_search`；
- 每轮按当前话题自动召回「恰好相关但那轮没常驻」的记忆，在不增加常驻预算的情况下提高在场率；
- 注入是一条中性提示（供参考、非指令），且每轮重算、失败放行（fail-open）。

## 文件

- `lib/core.js` —— 纯逻辑（用户消息提取、候选过滤、BM25 打分、预算渲染），内嵌 BM25（口径同
  `@max-null/dsh-memory` 0.18.0 的 `bm25FieldScores`，CJK 单字 + bigram，keywords 命中 ×2）
- `lib/index.js` —— Cordis 插件，挂 `system-prompt/assemble` waterfall，读 `ctx.memory.list`
- `test/` —— `node --test`（11 条，含只读真实库验证）

## 配置（可选，写在 profile 的 cordis.patch.yml）

```yaml
- id: memory-ripple
  config:
    enabled: true
    maxItems: 3
    maxCharsPerItem: 120
    budgetChars: 600
    excludeResident: true
    excludeStale: true
    minQueryChars: 2
    minScore: 0
```

## 安装（2026-12-16 已接入 web profile）

- 包目录：`/root/dsh-memory-ripple`
- profile `package.json`：`dsh-memory-ripple: link:/root/dsh-memory-ripple`，
  已插入 `dsh.profile.bundles`（紧跟 `@max-null/dsh-memory`）
- `profiles/web/node_modules/dsh-memory-ripple` → 指向包目录
- 重启 DSH web 后生效
- 还原：删掉 `profiles/web/node_modules/dsh-memory-ripple` 链接、从 bundles / dependencies 移除，
  或用同目录的 `package.json.bak-memory-ripple-20261216` 覆盖回去

## 设计参考

- 挂点与状态推导来自 [xiaobright/dsh-anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)：
  统一注入路径（`system-prompt/assemble`）、`compaction` 后重算、自出错 fail-open、配置错误 apply 期即抛。
- 本插件比 anchored 更轻：不做工具目录控制、不做阶段晋升；只补「这轮该想起哪条记忆」。
