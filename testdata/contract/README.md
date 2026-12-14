# Wire contract

The fixtures here are read by the tests of both sides: `src/contracts` (TypeScript) and `pkg/contract` (Go).
A change to a type needs the same change on the other side and in a fixture.

| File                    | Content                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `vocabulary.json`       | Error codes with their HTTP status, scopes, assistant modes                       |
| `responses.json`        | One body for each response type                                                   |
| `requests.json`         | Valid request bodies                                                              |
| `invalid-requests.json` | Bodies that the backend refuses, with the code and field of the error             |
| `streams.json`          | Chat streams as network chunks, the events they decode to, and the resulting turn |
| `stream-limits.json`    | Long events just below and just above the size limit                              |
| `stream-encode.json`    | Go-to-browser frames at the size limit and on encoding overflow                   |
| `stream-state.json`     | Provider state frames of the backend, and what each side's decoder reads          |

In `streams.json` a case has `chunks` (text) or `chunksBase64` (bytes). `turn` is the result of
`ChatTurnAccumulator` with the id prefix `call`. The Go side has no accumulator and does not check it.

In `stream-limits.json` an event is `before`, then `repeat` as often as `times` says, then `after`. `fits` tells
whether the decoders accept it.

In `stream-encode.json`, insert `repeat` repeated `times` times and the `pad` between the matching
`inputBefore` and `inputAfter` or `wireBefore` and `wireAfter`. Append the SSE line endings.
The Go test decodes the upstream form and checks that the encoder emits the exact bytes of the wire
form. The browser test decodes those same bytes. Adding a byte to the filler still fits upstream,
but encoding the normalized chunk returns a contract error. Both sides check its `terminal` frame.

In `stream-state.json`, each of `frames` is the exact wire form of a state that the Go encoder writes, which the
browser reads as a chunk without choices. `limit` builds a state of `before`, `repeat` times `times` and `after`,
whose frame is exactly at the size limit: one more `repeat` is a `payload_too_large` contract error. In `stream`,
`events` and `turn` are what the browser reads, and `upstreamEvents` what the Go decoder reads, which takes no state
from a model server. `upstream` is a chunk of a model server that names a state, which the Go decoder leaves out.

## Routes

All paths are below `/api/plugins/<plugin id>/resources`. Type names are the TypeScript ones.

| Route                                                               | Request                     | Response                            |
| ------------------------------------------------------------------- | --------------------------- | ----------------------------------- |
| `GET /v1/status`                                                    |                             | `Status`                            |
| `GET /v1/providers`                                                 |                             | `ProviderList`                      |
| `GET /v1/models?provider=<id>`                                      |                             | `ModelList`                         |
| `POST /v1/providers/models` (organization Admin only)               | `ProviderTestRequest`       | `ProviderTestResponse`              |
| `POST /v1/providers/test` (organization Admin only)                 | `ProviderTestRequest`       | `ProviderTestResponse`              |
| `POST /v1/chat`                                                     | `ChatRequest`               | Server-sent events, see below       |
| `GET /v1/conversations`                                             |                             | `ListResponse<ConversationSummary>` |
| `GET /v1/rules`, `/v1/skills`, `/v1/quickstarts`, `/v1/mcp/servers` |                             | `ListResponse` of full records      |
| `GET <collection>/{id}`                                             |                             | The record                          |
| `POST <collection>`                                                 | `CreateInput` of the fields | 201 and the record                  |
| `PUT <collection>/{id}`                                             | `UpdateInput` of the fields | The record with its new version     |
| `DELETE <collection>/{id}?version=<n>`                              |                             | 204                                 |
| `GET /v1/mcp/tools`                                                 |                             | `McpToolsResponse`                  |
| `POST /v1/mcp/call`                                                 | `McpCallRequest`            | `McpCallResult`                     |

## Rules

- Every response that is not 2xx has the body `{"error": {"code", "message", "field"?}}`.
- The backend refuses unknown request fields. The owner and the org come from the Grafana context only, and no
  type has a field that sets them. The `actor` of an MCP call is only compared with them.
- A response never holds a secret. It tells only whether one is set.
- A list is never null, in a response and in a request.
- An update replaces the whole record. In every request, a top-level field that the TypeScript type does not mark as
  optional must be in the body and must not be null. Otherwise the request fails with `invalid_request` and the
  name of the field. An empty list is valid and clears the stored one.
- An update or delete with an old `version` fails with `version_conflict`. The scope of a record never changes.
- A record of another user or org is `not_found`, so that its existence does not show.
- A request of `/v1/status`, of a record collection or of `/v1/mcp/tools` and `/v1/mcp/call` names the user of the
  page that sends it: `X-Assistant-Page-Org` holds the organization id and `X-Assistant-Page-Login` the login,
  percent-encoded. When they are missing or differ from the signed-in user and organization, a record or MCP route
  fails with `identity_changed`, and `/v1/status` reports that code as the problem of the storage. A page that stays
  open after a sign-in as another user in another tab reads and writes nothing for that user.
- `DecodeRequest` enforces each handler's HTTP request body limit and returns `payload_too_large` on overflow.
- Go validates record writes by Unicode code point count. Applicable names and titles are limited to 200,
  descriptions to 1000, and content and quickstart prompts to 32768. Skill names and chat tool definition
  names have their own ASCII patterns with a maximum of 64 characters. These are rules for incoming requests.
- The browser's `boundText` caps tool-result text in UTF-16 code units and marks truncation when preparing
  tool results for model context.

## Approval of MCP tools

- Every MCP tool asks the user before it runs. The exceptions are the tools in `autoApprovedTools` of the server
  record. Only those who may change the record set them: an Admin for an org server, the owner for a personal one.
- `autoApprovedTools` is a full list, like `headers`. A `PUT` with the name of a tool sets the exception, and a
  `PUT` without it clears the exception. The names are not empty, are unique, and are compared exactly.
- `readOnlyHint` of a tool is the claim of its server. It is for a label only. `requiresApproval` is our decision:
  it is false only for a tool in `autoApprovedTools`, and the browser reads a missing or odd value as true.
- Each item from `GET /v1/mcp/tools` carries the `serverVersion` used for discovery. Send that positive
  integer with every call, including calls covered by an exception. An edit to the enabled registration
  causes `version_conflict`. Refresh the catalog and review the updated tool before calling again.
- `GET /v1/mcp/tools` returns an opaque `actor` for the verified Grafana subject and organization, even when there
  are no tools. If verification is unavailable, `actor` is empty and the management page can still discover shared
  tools. Chat requires a nonempty actor to offer MCP tools.
- `POST /v1/mcp/call` returns `identity_missing` if the requester has no verified subject. Send the actor from the
  list with each call. A different actor returns `version_conflict`. Both checks run before the server lookup.
- `POST /v1/mcp/call` fails with `approval_required` when `approved` is false and the tool is not in
  `autoApprovedTools`, whatever the read-only hint says.
- When an update changes scheme, host or port of the URL, the server drops every stored header value and stores
  `autoApprovedTools` empty, also when the same update names tools. Header values that come with the update are
  kept. The manager sets the exceptions again with a second update.

## Chat stream

- Each event is `data: <ChatChunk>`. The stream ends with `data: [DONE]`.
- Before `[DONE]`, the backend can send the provider state of the answer in a frame of its own,
  `data: {"providerState": "<text>"}`. A state whose frame is over the size limit is left out, and so is a state that
  holds the API key, also behind JSON escapes. The Go decoder never takes a state from a model server.
- A failure before stream processing, such as an invalid request or missing configuration, is a normal
  HTTP error response. A terminal stream error is `data: {"error": {...}}` and ends the stream.
- The decoders of both sides accept what OpenAI-compatible servers send and give normalized events. When
  encoding succeeds, decoding the result gives the same event.
- A malformed event does not end the stream.
- Both decoders apply the same 1048576-byte UTF-8 limit, also when the browser decoder is given text. They
  count the current line and any retained data from earlier lines of the event. A single line includes its
  `data: ` prefix and excludes its line ending. A larger event is malformed with the reason `too_large`.
- The Go encoder applies the same limit to the resulting data line. Normalizing the JSON may add fields or
  escape text and move a chunk past the limit. The encoder returns a `payload_too_large` contract error
  and no frame. The proxy uses `ToErrorResponse` to get its error body, encodes it as an `EventError`, sends
  that bounded terminal frame, and stops reading upstream. This also applies when the first chunk overflows.
- Each side skips a byte order mark at the start of the stream, and allows only spaces, tabs and line breaks around
  `[DONE]`.

### Pieces of a tool call

`ChatTurnAccumulator` finds the call of a piece in this order:

1. A known id selects its call, whatever the index says.
2. Otherwise take the newest call with the piece's index. With no index on the piece, take the newest call.
   With no match, take the newest call if it still has no index.
3. If there is still no candidate, start a call.

An index or id that comes late is bound to the call that was found. Only the first id of a call is kept.

When step 2 finds a candidate, a named piece starts a new call if:

- The two ids exist and differ.
- The candidate already received arguments and has a different name.
- The candidate's arguments form a complete JSON object and the piece brings different, non-blank arguments.

Otherwise the piece continues the candidate. If the complete object is sent again verbatim, the repeat
adds no arguments. This also applies to a known id and to an arguments-only piece. When an arguments-only
piece finds a candidate and supplies different text after a complete object, the result is invalid JSON.
The tool loop must refuse those arguments.

A name in a piece that equals the name so far changes nothing, one that starts with the name so far replaces it, and
any other one is appended. So a split whose second piece starts with all of the first piece is read as a repeat. This
limit is accepted.
