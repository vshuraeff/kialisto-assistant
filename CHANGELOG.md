# Changelog

## 0.4.0 (2026-12-15)

### Chat workspace

- The conversation and message field fill the available width. Drag either sidebar divider to resize it.
  The browser remembers both widths separately.
- A collapsible timeline groups consecutive tool calls. Filter by tool or show only failures.
  Expand a call to inspect its results and panel links. Approval requests stay visible in the chat.
- Select **Chat** in the conversation header to see input and output token counts and the cost when available.

### OpenAI context limits

- When the OpenAI model list omits the context window, Kialisto reads the selected model's public card.
  The meter accounts for provider and administrator limits. The assistant also respects a separate input limit.
  If you restrict `model_allowed_origins`, allow `https://developers.openai.com` for these requests.
  They include neither API keys nor chat content.

## 0.3.1 (2026-12-15)

- Building Kialisto and the MCP lab server now requires Go 1.27.5 or later.
- The store now generates the 12-byte nonce explicitly for each MCP header and installation key check.
  In strict FIPS mode, Go continues to generate the nonce internally.
  Versions 0.3.0 and 0.3.1 can read each other's data without a migration.

## 0.3.0 (2026-12-15)

### Breaking storage change

- Kialisto starts with an empty store. Data from 0.2.x is not carried over.
- In-memory is the default. A restart loses chats, usage and billing data. Use PostgreSQL or MySQL
  for persistent data or multiple replicas. MySQL requires 8.0.17 or later. MariaDB is not supported.
- The maintenance tool now accepts only `assistant-store -cleanup UUID`.

### Upgrade from 0.2.x

1. Stop all replicas and back up Grafana, the old store, settings and key.
2. [Remove the old settings](docs/storage.md#upgrade-from-02x), including organization overrides.
3. Select the backend. For SQL, configure a clean store. Use the same base64 key for every organization and replica that uses it.
4. Restart and check storage before you remove the old data.

### Added

- The Storage settings tab selects In-memory, PostgreSQL or MySQL for an organization and tests the connection.
- MySQL can share the Grafana database. All plugin tables start with `kialisto_`.
- A warning appears in the conversation list, Usage and Storage while data is kept in memory.

### Fixed

- Settings pages report success only after Grafana returns the saved values. Disconnecting billing now works when it is the only setting.
- The plugin backend no longer reads or writes files.

## 0.2.0 (2026-12-14)

### Added

- `read_sql_table` can draw a grouped PostgreSQL read as a bar chart or a trend (`visualization`), and can join filters with OR (`filter_mode: "any"`).
- Bar charts with two units put the second unit on the right axis.
- `run_sql` accepts an optional `title`.
- Releases are built and published by GitHub Actions from `vX.Y.Z` tags, with SHA-1 and SHA-256 checksums.
- CI runs the tests, builds all platforms, runs the Grafana plugin validator on the package, and checks Go code with govulncheck and gosec.

### Fixed

- SQL panels put a currency unit only on monetary columns, not on counts, ratios or quantities.
- Panel titles no longer fall back to the raw query or selector; a copied query gets a readable title, a written title stays.
- Prometheus instant tables show readable label headers and hide `__name__` and the time column.
- Build with Go 1.27.5 and golang.org/x/net 0.64.0, which fix seven reachable vulnerabilities.

### Lab

- Sample orders get fresh timestamps each time the data stack starts.
- The seed script explains a failed Loki push that can come from low disk space.

## 0.1.0 (2026-12-14)

Initial public release of Kialisto, an AI assistant for self-managed Grafana.
