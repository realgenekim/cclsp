export type SemanticRequestStatus = {
  id: number;
  label: string;
  elapsed_ms: number;
  deadline_ms: number;
  timed_out: boolean;
};

export type SemanticQueueStatus = {
  active_count: number;
  active_requests: SemanticRequestStatus[];
  queue_depth: number;
  queued_requests: Array<{
    id: number;
    label: string;
    position: number;
    elapsed_ms: number;
    deadline_ms: number;
  }>;
  oldest_queued_ms: number | null;
};

export class SemanticRequestError extends Error {
  constructor(
    readonly code: 'semantic-queue-timeout' | 'semantic-request-timeout',
    readonly details: Record<string, unknown>
  ) {
    super(code);
  }
}

type Job<T> = {
  id: number;
  label: string;
  workspaceRoot: string;
  queuedAt: number;
  startedAt?: number;
  timedOut: boolean;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  queueTimer?: ReturnType<typeof setTimeout>;
};

type WorkspaceState = {
  active: Map<number, Job<unknown>>;
  queue: Job<unknown>[];
};

export class SemanticScheduler {
  private nextId = 1;
  private readonly workspaces = new Map<string, WorkspaceState>();

  constructor(
    private readonly maxConcurrent = 2,
    private readonly queueTimeoutMs = 5000,
    private readonly requestTimeoutMs = 55000
  ) {}

  run<T>(workspaceRoot: string, label: string, task: () => Promise<T>): Promise<T> {
    const state = this.state(workspaceRoot);
    return new Promise<T>((resolve, reject) => {
      const job: Job<T> = {
        id: this.nextId++,
        label,
        workspaceRoot,
        queuedAt: Date.now(),
        timedOut: false,
        task,
        resolve,
        reject,
      };
      if (state.active.size < this.maxConcurrent) {
        this.start(job, state);
        return;
      }
      state.queue.push(job as Job<unknown>);
      job.queueTimer = setTimeout(() => {
        const index = state.queue.findIndex((candidate) => candidate.id === job.id);
        if (index >= 0) state.queue.splice(index, 1);
        reject(
          new SemanticRequestError('semantic-queue-timeout', {
            workspace_root: workspaceRoot,
            request_id: job.id,
            label,
            queue_timeout_ms: this.queueTimeoutMs,
          })
        );
      }, this.queueTimeoutMs);
    });
  }

  status(workspaceRoot: string): SemanticQueueStatus {
    const now = Date.now();
    const state = this.workspaces.get(workspaceRoot);
    const active = state ? [...state.active.values()] : [];
    const queue = state?.queue ?? [];
    return {
      active_count: active.length,
      active_requests: active.map((job) => ({
        id: job.id,
        label: job.label,
        elapsed_ms: now - (job.startedAt ?? job.queuedAt),
        deadline_ms: this.requestTimeoutMs,
        timed_out: job.timedOut,
      })),
      queue_depth: queue.length,
      queued_requests: queue.map((job, index) => ({
        id: job.id,
        label: job.label,
        position: index + 1,
        elapsed_ms: now - job.queuedAt,
        deadline_ms: this.queueTimeoutMs,
      })),
      oldest_queued_ms:
        queue.length > 0 ? Math.max(...queue.map((job) => now - job.queuedAt)) : null,
    };
  }

  private state(workspaceRoot: string): WorkspaceState {
    const existing = this.workspaces.get(workspaceRoot);
    if (existing) return existing;
    const created: WorkspaceState = { active: new Map(), queue: [] };
    this.workspaces.set(workspaceRoot, created);
    return created;
  }

  private start<T>(job: Job<T>, state: WorkspaceState): void {
    if (job.queueTimer) clearTimeout(job.queueTimer);
    job.startedAt = Date.now();
    state.active.set(job.id, job as Job<unknown>);
    let callerSettled = false;
    const timeout = setTimeout(() => {
      callerSettled = true;
      job.timedOut = true;
      job.reject(
        new SemanticRequestError('semantic-request-timeout', {
          workspace_root: job.workspaceRoot,
          request_id: job.id,
          label: job.label,
          request_timeout_ms: this.requestTimeoutMs,
        })
      );
    }, this.requestTimeoutMs);

    Promise.resolve()
      .then(job.task)
      .then(
        (value) => {
          if (!callerSettled) {
            callerSettled = true;
            clearTimeout(timeout);
            job.resolve(value);
          }
        },
        (error) => {
          if (!callerSettled) {
            callerSettled = true;
            clearTimeout(timeout);
            job.reject(error);
          }
        }
      )
      .finally(() => {
        clearTimeout(timeout);
        state.active.delete(job.id);
        this.drain(state);
      });
  }

  private drain(state: WorkspaceState): void {
    while (state.active.size < this.maxConcurrent && state.queue.length > 0) {
      const next = state.queue.shift();
      if (next) this.start(next, state);
    }
  }
}

export const semanticScheduler = new SemanticScheduler();
