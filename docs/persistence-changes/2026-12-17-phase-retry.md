---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-phase-retry

English | [中文](2026-12-17-phase-retry.zh.md)

## Summary

The `subagent-phase-retry` source identifies the failed child selected for a retry. It extends the shared message type in inbox edits, user and developer messages, and title requests. The Session format stays at V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing sources retain their meaning. Without a matching retry notice, replay infers no retry request. Older V4 readers preserve unfamiliar source kinds, metadata and message content. The recorded text contains the retry instruction. The source helps the Host protect the queued message and suppress duplicate requests. It grants no tool permission or budget extension. Readers without the phase controller can replay the text without reconstructing its controls.

<a id="verification"></a>
## Verification

`pnpm exec vitest run packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts packages/subagent/tool-subagent/tests/coding-phase.spec.ts packages/api/session-controller/tests/commands-queue-attachment.host.spec.ts` passed. The tests cover preservation of unknown sources, duplicate retries and protection against edits to a queued retry.

<a id="dev-note"></a>
## Dev Note

None.
