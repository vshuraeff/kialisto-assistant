import { knowledgeSource } from '../knowledge/source';
import { mcpSource } from '../tools/mcp';
import { createNavigationTools } from '../tools/navigation';
import { createQuerySource } from './querySource';
import type { RegisteredSource } from './registry';

const navigationTools = createNavigationTools();

/**
 * Everything that gives tools, instructions or commands to the chat. Of two tools with one name the first counts, so
 * the sources of this plugin come before the remote ones.
 */
export const SOURCES: RegisteredSource[] = [
  { name: 'Query and alerting tools', source: () => createQuerySource() },
  { name: 'Navigation tools', source: { refresh: async () => {}, tools: () => navigationTools } },
  { name: 'Saved rules and skills', source: knowledgeSource },
  { name: 'MCP servers', source: mcpSource, remote: true },
];
