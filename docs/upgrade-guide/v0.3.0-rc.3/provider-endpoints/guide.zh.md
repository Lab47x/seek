---
kind: upgrade-guide
description: "远程模型端点必须使用 HTTPS，Codex 会拒绝不支持的生成选项。"
---

# 保护模型端点并重新连接 Codex

[English](guide.md) | 中文

## 变更

远程 HTTP 端点以及含凭据或片段的基础 URL 无法通过验证。Codex 会在启动前拒绝显式输出上限、温度和停止序列。更换已确认的 Codex 安装后，需要重新选择。

## 迁移

1. 检查 `cordis.patch.yml` 中的 `llm-pi-ai.providers.<id>.baseURL`。远程服务使用 HTTPS。本地开发时，`localhost`、`127.0.0.1` 或 `[::1]` 可使用 HTTP。
2. 删除 URL 中的凭据和片段，轮换已暴露的密钥，在**设置 → 模型 → API 密钥**中输入新密钥。获取模型列表以验证访问权限。
3. 在**设置 → 模型**中重新连接 Codex，确认安装和模型。如需限制生成参数，请选择支持这些限制的提供商。
