import { describe, expect, test } from 'bun:test';
import { WorkspaceLeaseScheduler } from './workspace-lease-scheduler.js';

describe('WorkspaceLeaseScheduler', () => {
  // INTENT-TEST: CCLSP-LIFECYCLE-001
  test('workspace-lease-fifo', async () => {
    const scheduler = new WorkspaceLeaseScheduler(4);
    const releases = await Promise.all(
      ['/a', '/b', '/c', '/d'].map((root) => scheduler.acquire(root))
    );
    expect(scheduler.status()).toMatchObject({
      activeWorkspaceCount: 4,
      activeWorkspaces: ['/a', '/b', '/c', '/d'],
      queueDepth: 0,
    });

    let fifthAdmitted = false;
    const fifth = scheduler.acquire('/e').then((release) => {
      fifthAdmitted = true;
      return release;
    });
    await Promise.resolve();
    expect(fifthAdmitted).toBe(false);
    expect(scheduler.status().queuedWorkspaces).toEqual(['/e']);

    releases[1]?.();
    const releaseFifth = await fifth;
    expect(fifthAdmitted).toBe(true);
    expect(scheduler.status().activeWorkspaces).toEqual(['/a', '/c', '/d', '/e']);
    releaseFifth();
    releases[0]?.();
    releases[2]?.();
    releases[3]?.();
  });

  test('concurrent work in one root shares one active workspace slot', async () => {
    const scheduler = new WorkspaceLeaseScheduler(1);
    const releaseFirst = await scheduler.acquire('/same');
    const releaseSecond = await scheduler.acquire('/same');
    expect(scheduler.status()).toMatchObject({
      activeWorkspaceCount: 1,
      activeWorkspaces: ['/same'],
    });
    expect(scheduler.leaseCount('/same')).toBe(2);
    releaseFirst();
    expect(scheduler.leaseCount('/same')).toBe(1);
    releaseSecond();
    expect(scheduler.leaseCount('/same')).toBe(0);
  });

  test('release is idempotent and queued roots retain FIFO order', async () => {
    const scheduler = new WorkspaceLeaseScheduler(1);
    const releaseA = await scheduler.acquire('/a');
    const admissions: string[] = [];
    const b = scheduler.acquire('/b').then((release) => {
      admissions.push('/b');
      return release;
    });
    const c = scheduler.acquire('/c').then((release) => {
      admissions.push('/c');
      return release;
    });
    releaseA();
    releaseA();
    const releaseB = await b;
    expect(admissions).toEqual(['/b']);
    releaseB();
    const releaseC = await c;
    expect(admissions).toEqual(['/b', '/c']);
    releaseC();
  });
});
