# Kialisto privacy policy

When you send a message, Kialisto sends chat text and context to the model provider
you select. This can include earlier messages, the current Grafana page, the time
range and items you mention.

Kialisto sends tool results back to the model. If the model requests a query and
the tool runs it, the result can include metric values, log lines or table rows.
If you use an MCP tool, its server receives the tool arguments.

When you archive a personal chat, Kialisto can send excerpts of your messages
and the model’s replies to a configured provider for a summary. This can be a
different provider from the one you used for the chat. Each provider’s privacy
policy applies to the data it receives.

Kialisto saves conversations, archive summaries, rules, skills, quickstarts, MCP server settings and
usage records, including token counts and costs when available. By default the plugin keeps these
records in memory until the process stops. An administrator can select PostgreSQL or MySQL
to keep them across restarts. Database backups can contain these records.
See [Storage and billing](storage.md).

Kialisto does not send telemetry to its developers or use tracking scripts.
