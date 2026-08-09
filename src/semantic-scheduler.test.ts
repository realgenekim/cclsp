import { describe, expect, test } from 'bun:test';
import { SemanticRequestError, SemanticScheduler } from './semantic-scheduler.js';

describe('SemanticScheduler', () => {
  test('bounds a six-query workspace, exposes progress, and does not block another workspace', async () => {
    const scheduler = new SemanticScheduler(2, 15, 25);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const held = [
      new Promise<void>((resolve) => {
        releaseFirst = resolve;
      }),
      new Promise<void>((resolve) => {
        releaseSecond = resolve;
      }),
    ];
    const calls = Array.from({ length: 6 }, (_, index) =>
      scheduler.run('/workspace/a', `var-${index + 1}`, async () => {
        if (index < 2) await held[index];
        return index;
      })
    );

    const saturated = scheduler.status('/workspace/a');
    expect(saturated.active_count).toBe(2);
    expect(saturated.queue_depth).toBe(4);
    expect(saturated.queued_requests.map((request) => request.position)).toEqual([1, 2, 3, 4]);
    expect(saturated.oldest_queued_ms).not.toBeNull();

    await expect(scheduler.run('/workspace/b', 'independent', async () => 'ready')).resolves.toBe(
      'ready'
    );

    const results = await Promise.allSettled(calls);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    const errors = results.map((result) =>
      result.status === 'rejected' ? result.reason : undefined
    );
    expect(errors.filter((error) => error instanceof SemanticRequestError)).toHaveLength(6);
    expect(errors.map((error) => error?.code).sort()).toEqual([
      'semantic-queue-timeout',
      'semantic-queue-timeout',
      'semantic-queue-timeout',
      'semantic-queue-timeout',
      'semantic-request-timeout',
      'semantic-request-timeout',
    ]);

    const timedOut = scheduler.status('/workspace/a');
    expect(timedOut.active_requests.every((request) => request.timed_out)).toBe(true);
    releaseFirst();
    releaseSecond();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scheduler.status('/workspace/a').active_count).toBe(0);
  });
});
