# Use

Open Kialisto from the top bar of Grafana to chat beside any page, or from **More apps** for a full page.
Both views show the same conversation.

Expand a group of tool calls to inspect the results. Select a tool name to filter the list.
On wide screens, you can view live panels beside the conversation.

![A resource check with 16 tool calls and live CPU and memory charts](https://raw.githubusercontent.com/vshuraeff/kialisto-assistant/master/docs/img/tool-calls.png)

- The answer appears while the model writes it. **Stop** ends it, **Retry** repeats a turn that failed or
  was stopped.
- The assistant finds and reads metrics, logs, traces and PostgreSQL tables by itself and shows the result as a live
  panel. It asks with **Approve** and **Reject** before it changes something, runs SQL that it wrote, queries a data
  source of another type, or uses a tool of an MCP server. There are two exceptions: SQL on a data source that an
  administrator marked as read-only, and a tool that the manager of its MCP server exempted.
- To investigate an incident with profiles, Kialisto sends a query to the profiling data source
  after you approve it. It uses the general data source query tool.
- It also tells which alerts fire and what their history is, and creates, changes and deletes alert rules and silences of
  Grafana, each with such a question. In the docked panel it opens dashboards and Explore for you. On the full page it
  gives a link to them.
- Type `@` to name a data source, a dashboard, a metric or a label. Metrics and labels are searched in the first five
  Prometheus data sources, from two characters on. Type `/` for the saved skills.
- An empty chat shows the saved quickstarts. One of them sets the mode and fills the text field, and you send it.
- Drag the inner edge of the chat list or the panels area to resize it. The chat fills the remaining width.
  Double-click a divider to reset its position. With the divider focused, use the arrow keys to move it or
  press Enter to reset it. The browser remembers each width separately for your account.
- Choose **Archive chat** in an open
  personal chat or select several personal chats in **History**. **Undo** cancels the whole batch for five seconds.
  Shared chats cannot be archived. An organization admin can choose **Delete permanently** in
  **History** and confirm to remove a shared chat for everyone. Usage totals remain.
  The shared chat DELETE request requires both the current `version` and `permanent=true`.
  When history is off, the list says why, and the chat still works.
- The panels area of the full page shows the query results as live panels, and below them links to the dashboards and
  panels that the assistant changed or read. **Add to dashboard** under a live panel puts a short request into the text
  field and attaches the panel to it like an `@` mention. You name the dashboard and send it, and the assistant makes the
  change with the usual approval. On the dashboard the panel follows the time range of the dashboard: the statement of
  a SQL read filters with Grafana's time macros instead of the moments of the live panel.
  After a turn ends, **Remove** or **Remove all panels** stops the live queries and clears the results and panel
  attachments from your personal conversation. Investigation findings stay in the report, with **removed result**
  in place of each missing source. Earlier chat text and saved dashboards stay as they were.
  If another tab saved changes first, retrying the save can create a separate conversation. The original can
  still contain the removed panels.
  **Back** in its toolbar returns to the page of Grafana from which you came, or to the Grafana home page when you
  opened the full page directly.
- A conversation that could not be saved stays open in the browser tab. The chat offers to try again, and
  the browser asks before the tab closes.
- Without a usable model the chat says what is missing and nothing can be sent. Administrators get a link
  to the settings. **Check again** reads the state anew.
- The numbers beside Send compare the latest request or an estimate for the next one (~) with the chat’s
  context limit. Point to, focus or tap the numbers to see where the size comes from. When a provider reports
  the model’s limit after an oversized request, the assistant uses it for one hour. Otherwise it uses the model list,
  then the [OpenAI model card](model-providers.md#openai-model-cards) for a direct OpenAI connection,
  then a fallback of 32,768 tokens. The administrator’s setting is a cap.
  It can shorten the window but cannot increase it.
  Older settings that saved 32,768 automatically count as empty. Enter and save that value again to keep it as a cap.
- A line above the input names the limits of the moment, for example rules that could not be loaded.
  Descriptions of tools from MCP servers may take a quarter of the context of the model. Tools that do not
  fit are left out, and the line says how many.
