---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-task-usage

English | [中文](2026-12-17-task-usage.zh.md)

## Summary

The required `task/usage` event records reservations, settlements and approved recovery for a root task. The Session format stays at V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Earlier logs contain no task records, so replay starts with no reservations or extensions. Reservations can omit the task, Session and tool call identifiers. A resume record requires a matching one-time approval for the current task. Acknowledging an outstanding attempt preserves its reservation. Readers that predate this event reject the unknown required type before adopting the log. They cannot resume work without accounting for its limits.

<a id="verification"></a>
## Verification

`pnpm exec vitest run packages/llm/token-meter/tests/task-budget.spec.ts packages/llm/token-meter/tests/task-recovery.spec.ts packages/session/session-persistence/tests/storage-contract.spec.ts` passed. The tests cover reservations, settlements, recovery with and without a checkpoint, and refusal of unknown required events.

<a id="dev-note"></a>
## Dev Note

None.
