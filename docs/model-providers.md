# Model providers

In Grafana, open the app’s **Model** settings tab. An administrator enables one or more providers and chooses the
default one. Each user picks a provider and a model of the enabled ones beside the chat input. The chat sends the
conversation to that provider only. Nothing goes to a provider that is not enabled.

| Provider                 | Where the backend sends requests                                                                                   | API key  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------- |
| Claude API (Anthropic)   | `https://api.anthropic.com`                                                                                        | Required |
| OpenAI API               | `https://api.openai.com/v1` and [public model cards](#openai-model-cards)                                          | Required |
| OpenRouter               | `https://openrouter.ai/api/v1`                                                                                     | Required |
| Ollama Cloud             | `https://ollama.com/v1`                                                                                            | Required |
| Ollama (local)           | The address that the administrator sets, by default `http://localhost:11434`, with `/v1` added when it has no path | Optional |
| Custom OpenAI-compatible | The URL that the administrator sets                                                                                | Optional |

Use the pay-as-you-go API key of each provider. There is no sign-in with a subscription, such as a claude.ai or
ChatGPT account. Grafana stores each key encrypted in the secure settings of the plugin. Only the backend reads it,
and it never reaches the browser. The backend sends a key only to the scheme, hostname and port that it was saved
for.

Set a **Default model** for each provider. Under **Advanced settings**, choose **Models available in chat** and
set the **Context window (tokens)**. If a model is missing, enter its exact ID in **Default model**.
Choose one of two modes per provider. **All models except** hides checked IDs and includes new compatible models
automatically. **Only selected models** allows just the checked IDs. Each mode remembers its own selection.
Save stores both lists and applies only the active mode to chat. Search by name or ID.
Use **Refresh models** to retrieve the full catalog when the saved list is restricted.
The default and summary models must both be permitted.

The plugin leaves out models that cannot answer a
chat with tools: by the model list of OpenRouter, which says what a model reads and writes, whether it takes tools and
which API paths serve it, so that a model served only for batches is left out of the list, and so is a model that
writes images or sound besides text when the list also serves it on the API for images, sound or video (such as
`/api/v1/images`). For the other providers the plugin goes by words in the id, such as embedding, tts, whisper, image
or moderation; these words also keep an OpenRouter model that writes sound or images besides text, such as
`openai/gpt-audio`, out of the suggestions, while it stays in the list. For OpenAI it also leaves out the realtime,
voice, search, Codex, deep research, computer use and healthcare models, by a list of id words in
`pkg/plugin/model.go`. A model of the allowed list and the default model are offered anyway. The settings and the chat
show the name that the provider gives a model (Anthropic and OpenRouter), or a name made of its id, with the id in
small text or in the tooltip. A name with hidden characters, such as a bidi override, is not shown, and a list shows
at most 1000 models; the default model and a picked model count as offered when they come later in the list of the
provider. The lists show the newest models first, each dated snapshot after its general model, with its date
written out, such as GPT 5.5 (23 Apr 2026). When a provider no longer offers its default model, users can still pick
another of its models in the chat. For Ollama (local) and Custom, a private CA certificate can be added to system
trust.

The backend keeps the model list of each enabled provider, for its address, key and CA certificate, until the
settings are saved again. It follows the caching headers of the provider as
[RFC 9111](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2) describes them:

- `max-age`, or `Expires` less `Date`, is the lifetime of the list, less its age when the response came: the
  larger of the time since its `Date` and its `Age` plus the time the request took
  ([§4.2.3](https://www.rfc-editor.org/rfc/rfc9111.html#section-4.2.3)). The list ages from its response, not from
  when the backend starts to use it. What is left is kept within 1 minute and 24 hours; a `must-revalidate` list can
  live less than a minute, or be stale at once.
- A `no-store` list goes only to the requests that wait for its read; the next request reads the list again in full.
- A `no-cache` list is asked for again before each use, and a `must-revalidate` list once it expires. When that
  request fails, the caller gets the failure and not the old list.
- The backend asks again with `ETag` or `Last-Modified`, so that an unchanged list comes back as a 304. The caching
  headers of the 304 replace those of the list, and a 304 without them keeps them. A list of several pages (Claude
  API) is read again in full, with the strictest headers of its pages, and goes stale when the first of its pages does.

Without such headers the list of a hosted provider lasts 1 hour, and that of Ollama (local) or Custom, which changes
when someone pulls a model, 1 minute. A model pulled into a working local Ollama is read with the first look at the
list after that minute, and the picker shows it from the look after that read. Any other expired list is still used while one request in the background reads it again. When that read
fails, the last list stays, the failure goes to the Grafana log once for the whole run of failures, and the read is
tried again after a minute. After a failed read of the providers, **Reload models** in the picker reads every list
again. A check with the saved key, address and CA certificate makes the next look at the list read it again. For
Ollama, the details of a model that could not be read are asked for again after 15 seconds, also while its list is
fresh.

Leaving the API key field after entering a key loads the model catalog. For a remote server using unencrypted
HTTP, use the **Refresh models** icon beside **Default model** to send the key explicitly. Refreshing the catalog
never sends a chat request or selects a model.
Choose a **Default model**, then press **Check** beside the API key. Each check can incur a charge from the provider.
**Check again** repeats the test for the current selection.

The provider switch keeps your settings when you turn it off. **Reset** turns the provider off, clears the
cached list of models and discards its draft settings. Saving removes its settings and API key. If it was the
default, the first remaining enabled provider becomes the default. If it supplied the summary model, summaries
return to Automatic. Reset keeps usage history, price snapshots, overrides and the separate Anthropic billing
connection. After an OpenRouter reset, the **Get default prices from OpenRouter** setting controls catalog estimates.

Both `POST /v1/providers/models` and `POST /v1/providers/test` require an organization Admin.
Only the test route can ask the explicitly selected model to call `check_tools` with no arguments.
The check never executes the tool. Without a model ID the backend only reads the catalog.

Check each provider you enable and repeat the check if you change its key, address, certificate or default model.
You can edit chat model lists for several providers and save them together without repeating the check.
The model must call the test tool or have a
positive tools flag in the model list. A text reply alone can clear “model not found” but cannot prove tool
support. After a tools refusal, check again for positive evidence or choose another model. If a retry is
inconclusive, the previous result for the same settings still applies. Wait for checks to finish.
You can save unrelated edits without checking unchanged providers again. If you change a default, check it
before switching the provider off to save that choice.

If you choose **Only selected models**, include the default model. **Check** flags any selected models the provider
reports as incompatible. It checks up to 1000 IDs of at most 512 characters each. If the list exceeds either limit,
shorten it and check again. If the provider’s model list cannot be read, try again later. For Custom, you
can enter a model ID and check it directly. If the model calls the test tool, you can save it. When the list
is unavailable, chat uses the configured allowed ids or, without an allowed list, just the configured default.

Without a typed key, the stored key is used under the same origin rule as in a chat. A typed
key goes only to the origin of the provider, or of the address in the form for Ollama (local) and Custom, through the
same outbound policy as the chat. The answer names no URL and no key, and one check of a provider runs at a time in an
organization. Each check costs the few tokens of that short chat, and writes one line to the Grafana log with the
organization, the user, the provider and the host, never the key or the path. The Claude API is used through its own
Messages API. Its thinking is kept between the turns of a conversation while the system prompt and the tools stay the
same: a change of the mode, of the rules or skills, or the last tool round of a turn starts without it. The system
prompt is cached. The structured reasoning of OpenRouter models (`reasoning_details`) is not replayed between tool
rounds. A refusal of the model and a stop by the content filter of the provider end the turn with a message that says
so.

Settings from before the providers, with one endpoint, mean the Custom provider, enabled and the default, until the
next save of the settings. Their stored key stays the key of Custom until a new key is saved for it or it is reset. The default chat timeout is ten minutes and the maximum is thirty minutes. It is the same
for every provider.

Set a comma-separated list of allowed origins in Grafana's configuration to restrict which model providers an
organization administrator can use. Operators should set it: without it, the check of a provider lets an
organization administrator try any address that the outbound policy permits. Each origin is a scheme, hostname and optional port. The list applies to every
provider, so add the origin of each provider from the table that you want to allow.

```ini
[plugin.vshuraeff-kialisto-app]
model_allowed_origins = https://models.example.com, http://model.internal:8080
```

Use the installed plugin ID in the section name. With an empty list, the outbound policy checks the origin of each
enabled provider.

The endpoint must resolve to an address the outbound policy permits. In this project's OrbStack lab,
`host.docker.internal` resolved within `0.0.0.0/8`, which the policy rejects.

Anyone with access to the app can read the URLs, CA certificates, default models and model lists from public plugin
settings. The status and provider lists of the chat name no URL and no key. Changing the scheme, hostname or effective
port of a URL clears its key. A change to the path or CA certificate preserves it.

## OpenAI model cards

When the OpenAI list omits the context size, the backend reads the selected model’s
[public card](https://developers.openai.com/api/docs/models/gpt-6-luna.md) from
`https://developers.openai.com/api/docs/models/<model-id>.md`. For a dated snapshot it uses the alias.
The request carries no API key or conversation data. If you restrict `model_allowed_origins`, include
`https://developers.openai.com` to allow these reads.

The meter shows the combined window. If the card also specifies a smaller input limit, the tooltip shows
it and the assistant applies it when fitting the conversation. The backend caches a card for one hour
and a failed lookup for one minute. If a refresh fails, the tab keeps its last card for the same selection.
Without a previous card it uses the [fallback](usage.md).
