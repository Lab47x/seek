---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-partial-usage

English | [中文](2026-12-17-partial-usage.zh.md)

## Summary

Assistant attempts, assistant messages and compaction summaries can mark incomplete provider counts with `TokenUsage.partial`. The Session format stays at V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Readers still accept unmarked samples and check the available counters before deriving an exact total. A marked sample reports a lower bound, even when the provider supplied a subtotal. Earlier V4 readers retain the same numeric counters and ignore the optional marker. They may display the subtotal without a warning. Message replay and tool execution use the recorded content independently of that display.

<a id="verification"></a>
## Verification

`pnpm exec vitest run packages/llm/llm-deepseek/tests/stream.spec.ts packages/llm/llm-pi-ai/tests/cli.spec.ts` passed. The tests cover missing counters, interrupted streams and complete usage.

<a id="dev-note"></a>
## Dev Note

None.
