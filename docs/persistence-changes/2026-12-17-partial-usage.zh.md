---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-partial-usage

[English](2026-12-17-partial-usage.md) | 中文

## 概述

助手调用尝试、助手消息和压缩摘要可通过 `TokenUsage.partial` 标记服务商提供的计数不完整。会话格式保持 V4。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-partial-usage
baseline: false
changes:
  - root: "event:assistant/attempt"
    previous: "2026-09-16-session-format-v4"
    after: "7f3769146f38db7169bb6899590efed3b66727451b9f8ebdf0ccd6c8abccfc07"
    decision: same-version
  - root: "event:assistant/message"
    previous: "2026-09-16-session-format-v4"
    after: "4bdb9d9fb4c21093fb90713d868885071da4d1129d578c91a08463b75187dfa6"
    decision: same-version
  - root: "event:compaction/summary"
    previous: "2026-09-16-session-format-v4"
    after: "574a5535c28384585668450764db0e516006e8cddf3710a356bb1098012cfc21"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

读取方仍接受没有标记的样本，并在推导精确总量前检查可用的计数器。带标记的样本仅表示下限，即使服务商提供了小计也是如此。较早的 V4 读取方会保留相同的数值并忽略这个可选标记，显示小计时可能没有提示。消息回放和工具执行使用记录的内容，不依赖该显示结果。

<a id="verification"></a>
## 验证

`pnpm exec vitest run packages/llm/llm-deepseek/tests/stream.spec.ts packages/llm/llm-pi-ai/tests/cli.spec.ts` 已通过。测试覆盖计数器缺失、流中断和用量完整的情况。

<a id="dev-note"></a>
## 开发备注

无。
