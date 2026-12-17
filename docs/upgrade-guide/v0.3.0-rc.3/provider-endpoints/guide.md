---
kind: upgrade-guide
description: "Remote model endpoints require HTTPS and Codex rejects unsupported generation options."
---

# Secure model endpoints and reconnect Codex

English | [中文](guide.zh.md)

## Change

Remote HTTP endpoints and base URLs containing credentials or fragments now fail validation. Codex rejects explicit output limits, temperature and stop sequences before launch. A confirmed Codex installation must be selected again after replacement.

## Migration

1. Check `llm-pi-ai.providers.<id>.baseURL` in `cordis.patch.yml`. Use HTTPS for remote services. Local development may use HTTP on `localhost`, `127.0.0.1` or `[::1]`.
2. Remove credentials and fragments from the URL, rotate exposed keys and enter the replacement in **Settings → Models → API key**. Fetch models to verify access.
3. Reconnect Codex under **Settings → Models** and confirm the installation and model. Choose a provider that enforces any required generation limits.
