// the wire contract between the browser and the plugin backend, and the tool interface of the agent loop.
// the Go side is pkg/contract. routes, rules and shared fixtures are in testdata/contract.

export * from './chat';
export * from './errors';
export * from './mcp';
export * from './providers';
export { ContractError, type Parser } from './parse';
export * from './records';
export * from './status';
export * from './stream';
export * from './tool';
