---
kind: upgrade-guide
description: "Web requires a one-time decision and a local Git checkout for tools that may cause changes."
---

# Prepare a workspace for tool approval

English | [中文](guide.zh.md)

## Change

The Web profile previously allowed tools that passed file and sandbox checks to run without a separate task decision. It now enables `workspace-changes.askBeforeEffects`. A one-time grant applies to the displayed operation and checkout. Missing snapshots, remote targets and detached shell jobs cannot use this grant. A rejection blocks other effects until the next human request.

## Migration

1. Open a local Git checkout with a committed baseline in Seek. Inspection tools remain available without a baseline.
2. Keep an interactive approval answerer enabled. Check the requested action, target and revision before choosing **Allow once**.
3. Run checks in the foreground. After rejecting an operation, submit a new request to authorize different work. Steering during the current turn and retrying the task both preserve the refusal.
