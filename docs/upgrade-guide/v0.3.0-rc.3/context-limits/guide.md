---
kind: upgrade-guide
description: "Compaction requires model capacity and spill previews share a batch limit, including failed calls."
---

# Check model capacity and tool output limits

English | [中文](guide.zh.md)

## Change

With `dsh-compaction-basic`, a missing model window used to produce a warning. Both regular and summary requests now require a declared window, including with `auto: false`. Implicit headroom scales to a quarter of the space after output, up to 65,536 tokens. Explicit summary limits can shrink to fit the destination. Checkpoints keep the full text of human instructions, so a long prompt alone may no longer shrink.

With `dsh-spill-policy`, the inline limit also bounds a batch by default. Blocked, replaced and skipped results and their extra context count toward it. A failed save or a reference that cannot fit leaves a bounded preview. Some output may be unavailable.

## Migration

1. Check `contextWindow` on each adapter model used by your profile, including `summarizationModel`. In `cordis.patch.yml`, omit fixed `headroomTokens` for adaptive sizing. Omit `maxTokens` for summary routes that cannot set a generation cap.
2. Set `maxBatchTokens` alongside `maxInlineTokens` if parallel results need more space. Custom spill stores must support checking the complete reference before writing to supply recoverable previews.
3. Send a short prompt to each route, run `/compact` after several tool results and check the checkpoint preview. Confirm oversized output includes a readable reference or an omission warning. Check the original action before retrying it.
