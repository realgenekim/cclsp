import { describe, expect, it } from 'bun:test';
import { displayUri, pathToUri } from './utils.js';

describe('displayUri', () => {
  it('converts file URIs to paths', () => {
    const result = displayUri(pathToUri('/tmp/example.clj'));

    expect(result).toMatchObject({
      scheme: 'file',
      filePath: '/tmp/example.clj',
    });
  });

  it('preserves non-file URIs without throwing', () => {
    expect(displayUri('jar:file:///tmp/library.jar!/core.clj')).toEqual({
      uri: 'jar:file:///tmp/library.jar!/core.clj',
      scheme: 'jar',
    });
  });

  it('marks malformed values as unknown', () => {
    expect(displayUri('not a uri')).toEqual({
      uri: 'not a uri',
      scheme: 'unknown',
    });
  });
});
