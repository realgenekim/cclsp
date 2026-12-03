import { describe, expect, test } from 'bun:test';
import {
  type WorkspaceLifecycle,
  type WorkspaceLifecycleFacts,
  projectWorkspaceLifecycle,
} from './workspace-lifecycle.js';

describe('workspace lifecycle projection', () => {
  const cases: Array<[WorkspaceLifecycle, WorkspaceLifecycleFacts]> = [
    ['cold', { running: false, initialized: false, childExited: false }],
    ['warming', { running: true, initialized: false, childExited: false }],
    ['ready', { running: true, initialized: true, childExited: false }],
    [
      'failed',
      {
        running: false,
        initialized: false,
        initializationError: 'initialize timed out',
        childExited: true,
      },
    ],
    ['stale', { running: true, initialized: true, childExited: true }],
  ];

  for (const [expected, facts] of cases) {
    test(`projects ${expected}`, () => {
      expect(projectWorkspaceLifecycle(facts)).toBe(expected);
    });
  }

  test('failure evidence outranks a dead child', () => {
    expect(
      projectWorkspaceLifecycle({
        running: true,
        initialized: false,
        initializationError: 'bad classpath',
        childExited: true,
      })
    ).toBe('failed');
  });
});
