import { parseObjectSchema, type ObjectSchema } from './chat';
import { parseErrorBody, type ErrorBody } from './errors';
import { arrayOf, boolean, nonEmptyString, object, positiveInteger, string } from './parse';
import { storedRecordShape, type StoredRecord } from './records';

/** A request header of an MCP server. Its value is a secret, so only its presence is reported. */
export interface McpHeader {
  name: string;
  isSet: boolean;
}

export interface McpServer extends StoredRecord {
  name: string;
  url: string;
  enabled: boolean;
  headers: McpHeader[];
  /** Names of the tools that run without asking the user. */
  autoApprovedTools: string[];
}

/** Without `value` the stored value is kept. */
export interface McpHeaderInput {
  name: string;
  value?: string;
}

/**
 * Use with CreateInput and UpdateInput. Both lists are full lists: what is not in them is removed. The URL
 * carries no credentials and no query: secrets belong in headers.
 *
 * When scheme, host or port change, the server drops every stored header value and stores
 * `autoApprovedTools` empty, even when the same update names tools. Show the record that comes back.
 */
export interface McpServerFields {
  name: string;
  url: string;
  enabled: boolean;
  headers: McpHeaderInput[];
  /** Unique names, as the MCP server spells them. */
  autoApprovedTools: string[];
}

export interface McpTool {
  serverId: string;
  serverVersion: number;
  /** The name on the MCP server. It is not unique across servers and may not fit the model API. */
  name: string;
  description: string;
  parameters: ObjectSchema;
  /** What the server claims. Use it for a label only, never to decide whether the call asks. */
  readOnlyHint: boolean;
  /** Our decision: false only when the manager of the server listed the tool in `autoApprovedTools`. */
  requiresApproval: boolean;
}

/** One unreachable server does not hide the tools of the others. */
export interface McpToolsResponse {
  /** Opaque name of the verified user and organization, or empty when verification is unavailable. */
  actor: string;
  items: McpTool[];
  failures: McpFailure[];
}

export interface McpFailure {
  serverId: string;
  error: ErrorBody;
}

export interface McpCallRequest {
  /** From the list that offered the tool. Calls require a verified user and the same user and organization as the list. */
  actor: string;
  serverId: string;
  serverVersion: number;
  tool: string;
  arguments: Record<string, unknown>;
  /** True after the user approved this call. If false, a tool that requires approval fails with `approval_required`. */
  approved: boolean;
}

export interface McpCallResult {
  text: string;
  truncated: boolean;
  /** The MCP server ran the tool and reported a failure. */
  isError: boolean;
}

export const parseMcpServer = object<McpServer>({
  ...storedRecordShape,
  name: string,
  url: string,
  enabled: boolean,
  headers: arrayOf(object<McpHeader>({ name: string, isSet: boolean })),
  autoApprovedTools: arrayOf(nonEmptyString),
});

export const parseMcpTools = object<McpToolsResponse>({
  actor: string,
  items: arrayOf(
    object<McpTool>({
      serverId: nonEmptyString,
      serverVersion: positiveInteger,
      name: nonEmptyString,
      description: string,
      parameters: parseObjectSchema,
      readOnlyHint: boolean,
      // anything that is not clearly a permission means that the call asks
      requiresApproval: (value) => value !== false,
    })
  ),
  failures: arrayOf(object<McpFailure>({ serverId: nonEmptyString, error: parseErrorBody })),
});

export const parseMcpCallResult = object<McpCallResult>({ text: string, truncated: boolean, isError: boolean });
