import { AsyncLocalStorage } from 'node:async_hooks';

type McpRequestContext = {
  updatePhase: (phase: string) => void;
};

const requestContext = new AsyncLocalStorage<McpRequestContext>();

export function withMcpRequestContext<T>(
  context: McpRequestContext,
  operation: () => Promise<T>
): Promise<T> {
  return requestContext.run(context, operation);
}

export function updateMcpRequestPhase(phase: string): void {
  requestContext.getStore()?.updatePhase(phase);
}
