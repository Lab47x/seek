---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-17-phase-retry

[English](2026-12-17-phase-retry.md) | 中文

## 概述

来源 `subagent-phase-retry` 标明选中重试的失败子会话。该来源扩展了收件箱变更、用户消息、开发者消息和标题请求共用的消息类型。会话格式保持 V4。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-phase-retry
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "060524b2d2840eb727d0c2f1c51c469681409b787d66be99827242591f893aeb"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "7efd821080bc0063854241b9f8b35d2b1ced8f6296e73f8c906fc50c36347297"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "0f0b30be969bf1763ea3fdec9be90f691a91412d22c86548758f4b7605f74ffa"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "4193537b11216911f3d15ae8f1d57b7da8009152fd66efc0e796178093dd8b0b"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有来源的含义保持不变。没有匹配的重试通知时，回放不会推断存在重试请求。较早的 V4 读取方会保留未知来源的种类、元数据和消息内容。记录的文本包含重试指令。宿主通过该来源保护排队的消息并抑制重复请求。该来源不授予工具权限或追加额度。缺少阶段控制器的读取方仍能回放文本，无需重建相应控件。

<a id="verification"></a>
## 验证

`pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts packages/subagent/tool-subagent/tests/coding-phase.spec.ts packages/api/session-controller/tests/commands-queue-attachment.host.spec.ts` 已通过。测试覆盖未知来源的保留、重复重试以及对排队重试消息的编辑保护。

<a id="dev-note"></a>
## 开发备注

无。
