---
description: "工具结果保留：文字和图片共享 token 预算，并通过完整结果文件恢复省略内容。"
kind: "package-reference"
---

# @deepseek-ai/dsh-spill-policy

[English](README.md) | 中文

## 概述

限制单个工具结果和整批结果的大小。过大的文字和图片结果包含预览，并在可用时附上已保存输出的路径。保存失败时，返回有上限的警告与预览。省略 `maxInlineTokens` 即可禁用保留策略。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将策略与溢写后端一起挂载。策略决策、取消与格式化完成后，模型可见的最终结果与转发的上下文共用预算。

### 最小配置

挂载 spill 后端，并以估算 token 数设置 `maxInlineTokens`：

```yaml
- name: '@deepseek-ai/dsh-spill-local'
- name: '@deepseek-ai/dsh-spill-policy'
  config:
    maxInlineTokens: 12500
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `maxInlineTokens` | 省略 | 保留的文字、图片、图片说明和提示的估算 token 上限；省略时禁用策略 |
| `maxBatchTokens` | `maxInlineTokens` | 整批根调用的估算上限，由提交的调用均分。需要设置内联上限。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-spill-policy)是每个受支持字段的穷尽式真源。负数或小数上限会让插件加载失败，而不是破坏每次调用的行为。

### 模型看到什么

保存前，存储会检查实际的读取提示是否符合预算。在有相应数据和剩余空间时，策略保留诊断类别、文件位置和退出状态。余量平分给首尾两端，图片整张保留。以下是典型预览。

```text
<retained head/tail preview>

(Omitted N bytes. Full formatted result stored at: /…/session-…/…-web_fetch.txt. Use read with offset/limit, or grep this path to search within it.)
```

提示会报告省略的字节数和图片数。结果文件保留全部已接受文字与各图片的可读路径。使用 `read` 读取指定范围，再用 `read_image` 查看图片。附件存储独立保存图片字节，不受 spill 清理影响。

### 哪些结果会受影响

批次预算包含消息封装、被阻止的反馈、替换值的渲染结果、已跳过调用和转发上下文。超长的 `read` 不会再次溢写。请单独读取一行，若该行仍超限，再用获授权的字节范围查看器。缩短的预览无法恢复此前已截断的内容。

### 尽力而为的故障行为

存储不可用、缺少图片计量或附件路径不可读时，策略会记录警告。面向 agent 的结果会收到有限的文字预览。恢复失败时，独立程序调用结果或嵌套分发日志会保留原内容。

### 持久日志副本

PTC 程序保留原始值。转发上下文计入外层调用预算，嵌套预览可缩减至恢复提示。如果额外上下文无法容纳，将被省略并发出警告。调度日志保留嵌套副本。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释该策略背后的设计决策；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

纯保留函数按成本选择有序内容，插件负责策略、读取提示和存储调用。文字使用现有 token-meter 估算。图片使用当前模型的 `imageRequestPricing`，并计入说明文字。DeepSeek 模型复用提供方的图片尺寸计算器。预算是估算值，不保证与实际分词结果完全一致。

### 两条分支

前置的 `tools/result-content` 监听器先委托后续处理，再限制最终内容与额外上下文。单独的 `tools/ptc-dispatch-log` 监听器处理嵌套日志副本。

<a id="shared-notice-ownership"></a>
### 共享通知的所有权

浏览器安全入口 `./notice` 负责 `formatSpillNotice(omitted, ref, images)` 和 `hasSpillNotice(text)`。它识别历史的仅字节提示和包含整张图片数量的提示，不改写已有记录。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`Config` 校验、两个 waterfall 监听器、共享替换辅助函数 |
| [`src/notice.ts`](src/notice.ts) | 浏览器安全的通知格式化与识别，以 `./notice` 发布 |
| [`src/retention.ts`](src/retention.ts) | 有序图文首尾保留的纯函数 |

### 故障模式

负数、小数或非安全整数预算会导致加载失败。恢复失败不会把已成功的工具操作变成失败操作。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。

- [spill 存储服务](../spill/README.zh.md)——策略替换背后的 `saveText` 约定。
- [dsh-spill-local](../spill-local/README.zh.md)——保存 spill 文本的本地后端。
- [Token meter](../../llm/token-meter/README.zh.md) — 共享文字估算和模型图片计量。
- [spill 子系统](../../../docs/subsystems/spill.zh.md)——共享词汇、归属与后端关系。

-----

<a id="model-experience"></a>
## 模型体验

### 过大的文字和图片结果

#### 模型看到什么

保留的前缀和后缀维持图片顺序，并在省略区间显示 `[...]`。末尾提示说明省略的文字字节数、整张图片数量及完整结果路径。读取该文件可以找到省略的文字和图片地址。

#### Token 影响

成功替换的结果在共享文字估算和当前模型图片计算器下不超过 `maxInlineTokens`，包括提示和图片说明文字。实际用量以提供方报告为准。

#### KV Cache 影响

仅追加；新可见内容位于可重用请求前缀之后，不会使现有 KV Cache 条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明策略在哪些情况下无法提供帮助。它们是当前的包约束。

- **文本识别无法认证输出来源**——工具也能打印相同的通知文本；`hasSpillNotice` 识别的是文本约定，不能证明策略保存过结果。
- **无法恢复**——存储或计量失败后，预览无法恢复省略的内容。重复任何操作前请检查当前状态。
- **预算过小**可能无法容纳最短提示。若结果缺少必要封装或内容，代理会在发送前停止。请增大上限或减少并行调用。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：开放方向。它明确不具权威性。

#### 未来：逐工具配置

`read` 例外避免在读取已有 spill 时又创建新的 spill。

#### 未来：更早的 spill

策略只处理最终已接受的内容。此前的提供方截断和工具自身的输出限制仍由各自负责。

</details>
