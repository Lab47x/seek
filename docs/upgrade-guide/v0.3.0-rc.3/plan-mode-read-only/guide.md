---
kind: upgrade-guide
description: "Plan mode refuses tools without an explicit read-only declaration."
---

# Plan mode enforces read-only execution

English | [中文](guide.zh.md)

## Change

Previously, plan guidance left every tool callable. During planning, the host now refuses unmarked tools with `PLAN_READ_ONLY`, including shell commands, file mutations and unrestricted delegation. The visible catalog stays stable. Program tools require read-only confinement and cannot request escalation.

## Migration

1. Review each custom tool registered through `ctx.tools.register()`. Add `planSafe: true` to its `defineTool()` options only when the tool cannot write workspace files or delegate work outside the same guards. Leave other tools unmarked.
2. Enter `/plan` and verify that inspection succeeds and a requested write is refused without an approval prompt.
3. Approve the completed plan or use `/plan off` to resume implementation. Ordinary permissions still apply.
