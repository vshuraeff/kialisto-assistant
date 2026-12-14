# MCP servers

To permit Streamable HTTP endpoints, set their exact origins in the plugin's Grafana ini section and restart Grafana.

```ini
[plugin.vshuraeff-kialisto-app]
mcp_allowed_origins = https://metrics.example.com, https://inventory.example.com:8443
```

An empty list disables outbound MCP traffic. Allow only services whose tools, paths and authentication
you trust. An origin entry permits paths on that scheme, host and port. The backend uses system TLS trust.
Each user may register eight personal servers per organization. An organization Admin may register eight
shared servers. Members can discover and call enabled shared servers with their configured credentials.

Calls require approval by default, including tools the server describes as read-only. The owner of a personal
server or an organization Admin for a shared server may grant named exceptions in `autoApprovedTools`, with
**Skip approval** in the editor of the server. The assistant then runs such a tool without a question, with any
arguments that the model chooses, also when it changes something. After a lost answer it asks before it repeats the
call. When an exception is taken away, the backend refuses the calls of pages that still know the old list. It also
refuses a call when another user has signed in since the page read the list of tools.
Changing the scheme, host or effective port clears the exceptions and existing header values. Enter fresh
values for the new origin and save a second update to grant new exceptions.

With SQLite the backend creates `<database_path>.key` with mode `0600` when a header value is first saved. Back up
this file separately under restricted access. Restore it beside the database under the corresponding
name. Anyone with both files can decrypt the headers. When the key is missing or incorrect, the server
record remains editable and discovery reports which server needs new header values. Restore the matching
key before re-entering values. Restoring an older key afterward makes headers encrypted with the replacement
key unreadable. A file of the wrong size or with permissions for others needs the Grafana operator to repair
its permissions or restore the 32-byte key. Key creation requires a filesystem that supports hard links.

Initialization, discovery and the registration check share 15 seconds per server. The tool then has
60 seconds to return its result, subject to the caller's deadline. Each HTTP response is limited to
512 KiB. The backend admits 16 simultaneous discovery requests and 16 tool calls, with up to two per
caller in each pool. Each discovery request checks up to four servers at once.

The call response includes up to 32 KiB of UTF-8 text, including inline text from embedded resources.
It reports omitted items and truncation. Grafana panel displays and resource links are never executed.
The plugin replaces exact configured header values and bearer tokens of at least 16 bytes in result text.
Shorter values pass through unchanged. Use long random credentials and avoid putting secrets in tool output.
If communication or decoding fails during a tool call, check the result on the MCP server before calling
again. The server may already have completed the operation.
