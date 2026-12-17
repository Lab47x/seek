---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-task-usage

[English](2026-12-17-task-usage.md) | 中文

## 概述

必读事件 `task/usage` 记录根任务的额度预留、结算和获批恢复操作。会话格式保持 V4。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-task-usage
baseline: false
changes:
  - root: "event:task/usage"
    previous: null
    after: "b6a957e1707beec7f8d29dc457b80dd563396deca16ffc7766b38a8e8e08ccbf"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

较早的日志没有任务记录，因此回放开始时没有预留额度或追加额度。预留记录可省略任务、会话和工具调用标识。恢复记录必须与当前任务的一次性批准相匹配。确认尚未结算的尝试会保留其预留额度。不认识此事件的旧版读取方会在接纳日志前拒绝未知的必读类型，无法在忽略额度限制的情况下恢复工作。

<a id="verification"></a>
## 验证

`pnpm exec vitest run packages/llm/token-meter/tests/task-budget.spec.ts packages/llm/token-meter/tests/task-recovery.spec.ts packages/session/session-persistence/tests/storage-contract.spec.ts` 已通过。测试覆盖额度预留、结算、有或无检查点时的恢复以及对未知必读事件的拒绝。

<a id="dev-note"></a>
## 开发备注

无。
