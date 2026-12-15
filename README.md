# Kialisto

![Kialisto](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/src/img/banner.png)

Kialisto is an AI-driven incident investigation engine for self-managed Grafana. Ask in plain language
to triage an incident, investigate its root cause, write a query, build a dashboard or manage alerts.
Kialisto sends prompts and answers only to model providers that an administrator enables in the plugin settings.

The name means “the why specialist” in Esperanto, from *kial* (“why”) and *-isto* (“specialist”).

![Kialisto checking system resources with tool calls and live Grafana panels](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/docs/img/tool-calls.png)

## What you can do

- Investigate an incident across metrics, logs and traces, then export the report as Markdown.
- Read panel data, build dashboards and review proposed changes before saving them.
- Check which alerts are firing and manage alert rules and silences.
- Query PostgreSQL tables and review generated SQL before it runs, unless an administrator
  has marked the data source as read-only.
- Connect MCP servers and approve tool calls unless the server manager has exempted the tool.
- Track token counts and costs by chat, provider and model.

<details>
<summary>See the usage breakdown</summary>

![Daily token counts and estimated costs in Kialisto](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/docs/img/usage.png)

</details>

## Requirements

Kialisto requires self-managed Grafana 13.4.0 or later. You don’t need Grafana Cloud.
To build from source, you need Bun 1.4.5 or later and Go 1.27.5 or later.

Kialisto keeps data in memory by default. To keep history across restarts, configure PostgreSQL or MySQL.
Read the [storage guide](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/storage.md) before upgrading from 0.2.x.

## Quick start

1. Build the plugin for Linux on amd64 from the repository root.

   ```sh
   bun install --frozen-lockfile
   bun run build
   bun run build:backend
   ```

2. Copy the contents of `dist/` to `<plugins directory>/vshuraeff-kialisto-app/`.
   Kialisto is unsigned. Add its ID to `allow_loading_unsigned_plugins` in the `[plugins]`
   section of `grafana.ini`, then restart Grafana.
3. As a Grafana administrator, enable Kialisto in the plugin list. Open its **Model** tab,
   enable a provider and paste its API key if required. Choose a default model and select
   **Save model settings**.
4. Open Kialisto from the top bar or **More apps**. Ask a question such as
   “Which alerts are firing right now?”

## Documentation

- [Installation](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/installation.md)
- [Model providers](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/model-providers.md)
- [Chat, approvals and live panels](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/usage.md)
- [Storage, usage history and billing](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/storage.md)
- [MCP servers](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/mcp-servers.md)
- [Query tools and SQL approvals](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/query-tools.md)
- [Dashboards](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/dashboards.md)
- [Contributor lab](https://github.com/vshuraeff/kialisto-assistant/blob/master/docs/lab.md)

## License

[MIT](https://github.com/vshuraeff/kialisto-assistant/blob/master/LICENSE)

## Trademarks

Kialisto contains no code, prompts, text or artwork from the proprietary Grafana Assistant plugin.
Grafana is a trademark of Grafana Labs. Kialisto is an independent project and is not affiliated with, endorsed or sponsored by Grafana Labs.

The names and logos of Anthropic, Claude, OpenAI, OpenRouter and Ollama are trademarks of their owners: Anthropic PBC, OpenAI, OpenRouter, Inc. and Ollama Inc. The plugin shows them only to identify which provider a model comes from. It is not affiliated with or endorsed by them.
