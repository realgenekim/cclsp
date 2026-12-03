export type WorkspaceLifecycle = 'cold' | 'warming' | 'ready' | 'failed' | 'stale';

export interface WorkspaceLifecycleFacts {
  running: boolean;
  initialized: boolean;
  initializationError?: string | null;
  childExited: boolean;
}

/**
 * Project one workspace lifecycle from captured facts.
 *
 * This function never waits for, starts, stops, or recovers a process. Public
 * status and request admission must consume this projection instead of
 * independently interpreting ServerState.
 */
export function projectWorkspaceLifecycle({
  running,
  initialized,
  initializationError,
  childExited,
}: WorkspaceLifecycleFacts): WorkspaceLifecycle {
  if (initializationError) return 'failed';
  if (running && childExited) return 'stale';
  if (!running) return 'cold';
  if (initialized) return 'ready';
  return 'warming';
}
