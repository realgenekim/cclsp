import type { WorkspaceLifecycle } from './workspace-lifecycle.js';

export type WorkspacePoolWorkerFacts = {
  workspaceRoot: string;
  lifecycle: WorkspaceLifecycle;
  activeLeases: number;
  outstandingRequests: number;
  lastUsedAt: number;
};

export type WorkspaceEvictionEligibility = {
  eligible: boolean;
  idleMs: number;
  expired?: boolean;
  reason?: 'leased' | 'initializing' | 'outstanding-requests' | 'not-ready';
};

export type WorkspaceReapPlan = {
  nonresidentRemovals: string[];
  expired: string[];
  capacityEvictions: string[];
  protected: Array<{ workspaceRoot: string; reason: string }>;
  capacityAvailable: boolean;
  shortfall: number;
};

/** INTENT: CCLSP-LIFECYCLE-001 */
/** INTENT: CCLSP-LIFECYCLE-002 */
export function workspaceEvictionEligibility(
  worker: WorkspacePoolWorkerFacts,
  now: number,
  idleTtlMs: number
): WorkspaceEvictionEligibility {
  const idleMs = Math.max(0, now - worker.lastUsedAt);
  if (worker.activeLeases > 0) return { eligible: false, idleMs, reason: 'leased' };
  if (worker.lifecycle === 'warming') {
    return { eligible: false, idleMs, reason: 'initializing' };
  }
  if (worker.outstandingRequests > 0) {
    return { eligible: false, idleMs, reason: 'outstanding-requests' };
  }
  if (worker.lifecycle !== 'ready') return { eligible: false, idleMs, reason: 'not-ready' };
  return { eligible: true, idleMs, expired: idleMs >= idleTtlMs };
}

/**
 * Compile one deterministic reap decision from a captured pool snapshot.
 * The imperative server manager may execute only the returned CWDs.
 */
export function planWorkspaceReap({
  workers,
  now,
  idleTtlMs,
  maxResidentWorkspaces,
  incomingResidents,
}: {
  workers: WorkspacePoolWorkerFacts[];
  now: number;
  idleTtlMs: number;
  maxResidentWorkspaces: number;
  incomingResidents: number;
}): WorkspaceReapPlan {
  const classified = workers.map((worker) => ({
    worker,
    eligibility: workspaceEvictionEligibility(worker, now, idleTtlMs),
  }));
  const nonresidentRemovals = classified
    .filter(
      ({ worker }) =>
        worker.lifecycle === 'cold' || worker.lifecycle === 'failed' || worker.lifecycle === 'stale'
    )
    .map(({ worker }) => worker.workspaceRoot)
    .sort();
  const nonresidentRoots = new Set(nonresidentRemovals);
  const lru = classified
    .filter(
      ({ worker, eligibility }) =>
        !nonresidentRoots.has(worker.workspaceRoot) && eligibility.eligible
    )
    .sort(
      (left, right) =>
        left.worker.lastUsedAt - right.worker.lastUsedAt ||
        left.worker.workspaceRoot.localeCompare(right.worker.workspaceRoot)
    );
  const expired = lru
    .filter(({ eligibility }) => eligibility.expired)
    .map(({ worker }) => worker.workspaceRoot);
  const expiredRoots = new Set(expired);
  const residentAfterExpiry = workers.length - nonresidentRemovals.length - expired.length;
  const needed = Math.max(
    0,
    residentAfterExpiry + Math.max(0, incomingResidents) - maxResidentWorkspaces
  );
  const capacityEvictions = lru
    .filter(({ worker }) => !expiredRoots.has(worker.workspaceRoot))
    .slice(0, needed)
    .map(({ worker }) => worker.workspaceRoot);
  const shortfall = Math.max(0, needed - capacityEvictions.length);

  return {
    nonresidentRemovals,
    expired,
    capacityEvictions,
    protected: classified
      .filter(
        ({ worker, eligibility }) =>
          !nonresidentRoots.has(worker.workspaceRoot) && !eligibility.eligible
      )
      .map(({ worker, eligibility }) => ({
        workspaceRoot: worker.workspaceRoot,
        reason: eligibility.reason ?? 'not-ready',
      }))
      .sort((left, right) => left.workspaceRoot.localeCompare(right.workspaceRoot)),
    capacityAvailable: shortfall === 0,
    shortfall,
  };
}
