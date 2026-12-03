import { describe, expect, test } from 'bun:test';
import {
  type WorkspacePoolWorkerFacts,
  planWorkspaceReap,
  workspaceEvictionEligibility,
} from './workspace-pool-policy.js';

const now = 1_000_000;
const ttl = 600_000;

function worker(
  workspaceRoot: string,
  overrides: Partial<WorkspacePoolWorkerFacts> = {}
): WorkspacePoolWorkerFacts {
  return {
    workspaceRoot,
    lifecycle: 'ready',
    activeLeases: 0,
    outstandingRequests: 0,
    lastUsedAt: now - 1_000,
    ...overrides,
  };
}

describe('workspace pool policy', () => {
  // INTENT-TEST: CCLSP-LIFECYCLE-001
  test('workspace-pool-protects-live-work', () => {
    const protectedCases: WorkspacePoolWorkerFacts[] = [
      worker('/leased', { activeLeases: 1, lastUsedAt: 0 }),
      worker('/warming', { lifecycle: 'warming', lastUsedAt: 0 }),
      worker('/outstanding', { outstandingRequests: 1, lastUsedAt: 0 }),
    ];

    for (const facts of protectedCases) {
      expect(workspaceEvictionEligibility(facts, now, ttl)).toEqual({
        eligible: false,
        idleMs: now - facts.lastUsedAt,
        reason:
          facts.activeLeases > 0
            ? 'leased'
            : facts.lifecycle === 'warming'
              ? 'initializing'
              : 'outstanding-requests',
      });
    }

    const plan = planWorkspaceReap({
      workers: protectedCases,
      now,
      idleTtlMs: ttl,
      maxResidentWorkspaces: 2,
      incomingResidents: 1,
    });
    expect(plan.expired).toEqual([]);
    expect(plan.nonresidentRemovals).toEqual([]);
    expect(plan.capacityEvictions).toEqual([]);
    expect(plan.capacityAvailable).toBe(false);
    expect(plan.shortfall).toBe(2);
  });

  test('stale and failed children release resident capacity without becoming live eviction victims', () => {
    const plan = planWorkspaceReap({
      workers: [
        worker('/stale', { lifecycle: 'stale' }),
        worker('/failed', { lifecycle: 'failed' }),
        worker('/warming', { lifecycle: 'warming' }),
      ],
      now,
      idleTtlMs: ttl,
      maxResidentWorkspaces: 2,
      incomingResidents: 1,
    });
    expect(plan.nonresidentRemovals).toEqual(['/failed', '/stale']);
    expect(plan.expired).toEqual([]);
    expect(plan.capacityEvictions).toEqual([]);
    expect(plan.capacityAvailable).toBe(true);
    expect(plan.protected).toEqual([{ workspaceRoot: '/warming', reason: 'initializing' }]);
  });

  // INTENT-TEST: CCLSP-LIFECYCLE-002
  test('workspace-pool-expires-idle', () => {
    const below = worker('/below', { lastUsedAt: now - ttl + 1 });
    const boundary = worker('/boundary', { lastUsedAt: now - ttl });
    const beyond = worker('/beyond', { lastUsedAt: now - ttl - 1 });

    expect(workspaceEvictionEligibility(below, now, ttl).expired).toBe(false);
    expect(workspaceEvictionEligibility(boundary, now, ttl).expired).toBe(true);
    expect(workspaceEvictionEligibility(beyond, now, ttl).expired).toBe(true);

    const plan = planWorkspaceReap({
      workers: [below, boundary, beyond],
      now,
      idleTtlMs: ttl,
      maxResidentWorkspaces: 8,
      incomingResidents: 0,
    });
    expect(plan.expired).toEqual(['/beyond', '/boundary']);
    expect(plan.capacityEvictions).toEqual([]);
    expect(plan.capacityAvailable).toBe(true);
  });

  // INTENT-TEST: CCLSP-LIFECYCLE-002
  test('workspace-pool-lru', () => {
    const workers = [
      worker('/z-tied', { lastUsedAt: 100 }),
      worker('/a-tied', { lastUsedAt: 100 }),
      worker('/newer', { lastUsedAt: 200 }),
      worker('/leased-oldest', { lastUsedAt: 0, activeLeases: 1 }),
    ];
    const plan = planWorkspaceReap({
      workers,
      now: 500,
      idleTtlMs: 10_000,
      maxResidentWorkspaces: 3,
      incomingResidents: 2,
    });
    expect(plan.expired).toEqual([]);
    expect(plan.capacityEvictions).toEqual(['/a-tied', '/z-tied', '/newer']);
    expect(plan.capacityAvailable).toBe(true);
    expect(plan.shortfall).toBe(0);
  });

  test('capacity counts expired workers before selecting additional LRU victims', () => {
    const plan = planWorkspaceReap({
      workers: [
        worker('/expired', { lastUsedAt: 0 }),
        worker('/old', { lastUsedAt: now - 10 }),
        worker('/new', { lastUsedAt: now - 1 }),
      ],
      now,
      idleTtlMs: ttl,
      maxResidentWorkspaces: 2,
      incomingResidents: 1,
    });
    expect(plan.expired).toEqual(['/expired']);
    expect(plan.capacityEvictions).toEqual(['/old']);
    expect(plan.capacityAvailable).toBe(true);
  });

  test('all combinations preserve protected workers', () => {
    const lifecycles: WorkspacePoolWorkerFacts['lifecycle'][] = [
      'cold',
      'warming',
      'ready',
      'failed',
      'stale',
    ];
    for (const lifecycle of lifecycles) {
      for (const activeLeases of [0, 1]) {
        for (const outstandingRequests of [0, 1]) {
          for (const idleMs of [ttl - 1, ttl, ttl + 1]) {
            const facts = worker('/matrix', {
              lifecycle,
              activeLeases,
              outstandingRequests,
              lastUsedAt: now - idleMs,
            });
            const result = workspaceEvictionEligibility(facts, now, ttl);
            const expectedEligible =
              lifecycle === 'ready' && activeLeases === 0 && outstandingRequests === 0;
            expect(result.eligible).toBe(expectedEligible);
            if (expectedEligible) expect(result.expired).toBe(idleMs >= ttl);
          }
        }
      }
    }
  });
});
