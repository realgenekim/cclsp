export type WorkspaceLeaseSchedulerStatus = {
  maxActiveWorkspaces: number;
  maxQueuedLeases: number;
  activeWorkspaceCount: number;
  activeWorkspaces: string[];
  queueDepth: number;
  queuedWorkspaces: string[];
};

type QueuedLease = {
  workspaceRoot: string;
  resolve: (release: () => void) => void;
};

/** INTENT: CCLSP-LIFECYCLE-001 */
export class WorkspaceLeaseScheduler {
  private readonly active = new Map<string, number>();
  private readonly queue: QueuedLease[] = [];

  constructor(
    private readonly maxActiveWorkspaces = 4,
    private readonly maxQueuedLeases = 64
  ) {
    if (!Number.isInteger(maxActiveWorkspaces) || maxActiveWorkspaces < 1) {
      throw new Error('maxActiveWorkspaces must be a positive integer');
    }
    if (!Number.isInteger(maxQueuedLeases) || maxQueuedLeases < 1) {
      throw new Error('maxQueuedLeases must be a positive integer');
    }
  }

  acquire(workspaceRoot: string): Promise<() => void> {
    if (this.active.has(workspaceRoot) || this.active.size < this.maxActiveWorkspaces) {
      return Promise.resolve(this.admit(workspaceRoot));
    }
    if (this.queue.length >= this.maxQueuedLeases) {
      return Promise.reject(new Error('workspace-lease-queue-full'));
    }
    return new Promise((resolve) => {
      this.queue.push({ workspaceRoot, resolve });
    });
  }

  leaseCount(workspaceRoot: string): number {
    return this.active.get(workspaceRoot) ?? 0;
  }

  status(): WorkspaceLeaseSchedulerStatus {
    return {
      maxActiveWorkspaces: this.maxActiveWorkspaces,
      maxQueuedLeases: this.maxQueuedLeases,
      activeWorkspaceCount: this.active.size,
      activeWorkspaces: [...this.active.keys()].sort(),
      queueDepth: this.queue.length,
      queuedWorkspaces: this.queue.map((lease) => lease.workspaceRoot),
    };
  }

  private admit(workspaceRoot: string): () => void {
    this.active.set(workspaceRoot, (this.active.get(workspaceRoot) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.active.get(workspaceRoot) ?? 1) - 1;
      if (remaining > 0) this.active.set(workspaceRoot, remaining);
      else this.active.delete(workspaceRoot);
      this.drain();
    };
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const next = this.queue[0];
      if (!next) return;
      if (!this.active.has(next.workspaceRoot) && this.active.size >= this.maxActiveWorkspaces) {
        return;
      }
      this.queue.shift();
      next.resolve(this.admit(next.workspaceRoot));
    }
  }
}
