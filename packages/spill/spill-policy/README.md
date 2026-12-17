---
description: "Tool-result retention with a shared text/image token budget and readable recovery files."
kind: "package-reference"
---

# @deepseek-ai/dsh-spill-policy

English | [中文](README.zh.md)

## Summary

Limit individual tool results and complete batches. Oversized text and image results include a preview and, when available, a path to the saved output. A failed save leaves a bounded warning and preview. Omit `maxInlineTokens` to disable retention.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the policy alongside a spill backend. The final model-visible result shares its allowance with forwarded context after policy, cancellation and formatting.

### Minimal configuration

Load a spill backend and set `maxInlineTokens` in estimated tokens:

```yaml
- name: '@deepseek-ai/dsh-spill-local'
- name: '@deepseek-ai/dsh-spill-policy'
  config:
    maxInlineTokens: 12500
```

| Field | Default | Meaning |
|---|---|---|
| `maxInlineTokens` | omitted | Estimated token cap for retained text, images, image descriptions, and notices; omission disables retention |
| `maxBatchTokens` | `maxInlineTokens` | Estimated root batch cap divided equally among submitted calls. Requires an inline cap. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-spill-policy) is the exhaustive source for every accepted field. A negative or fractional cap fails plugin load rather than corrupting per-call behavior.

### What the model sees

Before saving, the store checks whether the exact retrieval notice fits. The policy keeps a diagnostic category, file location and exit status when available and affordable. It divides the remaining allowance between the two ends, retaining whole images. A typical preview follows.

```text
<retained head/tail preview>

(Omitted N bytes. Full formatted result stored at: /…/session-…/…-web_fetch.txt. Use read with offset/limit, or grep this path to search within it.)
```

The notice reports omitted bytes and images. The result file keeps all accepted text and each readable image path. Use `read` to retrieve a range and `read_image` to inspect an image. Attachment storage retains the bytes independently of spill cleanup.

### Which results are affected

The batch budget includes message framing, blocked feedback, rendered value replacements, skipped calls and forwarded context. An oversized `read` never spills again. Request one line alone, then use an authorized byte-range viewer if that line still exceeds the limit. A shortened preview cannot recover earlier truncation.

### Best-effort failure behavior

Unavailable storage, missing image pricing and unreadable attachment paths trigger a warning. Agent-facing results receive a bounded text preview. A standalone programmatic result or nested dispatch log retains its original content when recovery fails.

### The durable log copy

PTC programs keep their canonical values. The policy prices forwarded context against the outer call and can reduce a nested preview to its recovery notice. If the extra context cannot fit, it is omitted with a warning. The dispatch log retains the nested copy.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the policy; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The pure retention function selects ordered content by cost; the plugin owns policy, recovery text, and storage calls. Text uses the existing token-meter estimate. Images use the active route's `imageRequestPricing`, including descriptor text. DeepSeek routes reuse the provider's image-dimension calculator. The budget is an estimate, not an exact tokenizer guarantee.

### The two arms

The prepended `tools/result-content` listener delegates before bounding final content and additional context. The separate `tools/ptc-dispatch-log` listener processes nested log copies.

<a id="shared-notice-ownership"></a>
### Shared notice ownership

The browser-safe `./notice` entry owns `formatSpillNotice(omitted, ref, images)` and `hasSpillNotice(text)`. It recognizes both historical byte-only notices and notices with whole-image counts without changing recorded text.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` validation, the two waterfall listeners, the shared replacement helper |
| [`src/notice.ts`](src/notice.ts) | Browser-safe notice formatting and recognition, published as `./notice` |
| [`src/retention.ts`](src/retention.ts) | Pure ordered text/image head-tail retention |

### Failure modes

Negative, fractional or unsafe integer budgets fail at load. Failed recovery cannot change a successful tool outcome into a failed action.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough.

- [Spill storage service](../spill/README.md) — the `saveText` contract behind the policy's replacement.
- [dsh-spill-local](../spill-local/README.md) — the local backend that stores the spilled text.
- [Token meter](../../llm/token-meter/README.md) — shared text estimates and route image accounting.
- [Spill subsystem](../../../docs/subsystems/spill.md) — the shared vocabulary, ownership, and backend relationships.

-----

<a id="model-experience"></a>
## Model Experience

### Oversized text and image results

#### What the model sees

The retained prefix and suffix keep image order, with `[...]` at the omitted interval. The final notice names omitted text bytes, optional whole-image counts, and the complete-result path. Reading that file reveals the omitted text and image addresses.

#### Token effect

A successful replacement fits `maxInlineTokens` under the shared text estimate and active route's image calculator, including notices and image descriptor text. Provider-reported usage remains authoritative.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the policy cannot help. They are current package constraints.

- **Text recognition cannot authenticate output** — a tool can print the same notice text; `hasSpillNotice` identifies a text convention, not proof that the policy saved a result.
- **Unavailable recovery** — the preview cannot restore omitted content after storage or pricing fails. Inspect current state before repeating any action.
- **Very small budgets** can prevent even a minimal notice from fitting. The agent stops before sending a result without required framing or content. Increase the limits or use fewer parallel calls.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open directions. It is explicitly non-authoritative.

#### Future: per-tool configuration

The `read` exception avoids creating a new spill while retrieving an existing one.

#### Future: earlier spill

The policy only sees final accepted content. Earlier provider truncation and tool-owned output limits remain outside its scope.

</details>
