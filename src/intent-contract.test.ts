import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

type Intent = {
  id: string;
  status: 'active' | 'retired' | 'superseded';
  ears: string;
  misreadings: string[];
  boundaries: string[];
  tests: string[];
};

type Registry = { intents: Intent[] };

const repositoryRoot = process.cwd();
const sourceRoot = join(repositoryRoot, 'src');
const registry = JSON.parse(
  readFileSync(join(repositoryRoot, 'docs/intent/registry.json'), 'utf8')
) as Registry;

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

function taggedIds(files: string[], tag: 'INTENT' | 'INTENT-TEST'): Map<string, string[]> {
  const pattern = new RegExp(`\\b${tag}: ([A-Z][A-Z0-9-]+)\\b`, 'g');
  const witnesses = new Map<string, string[]>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      const id = match[1];
      if (!id) continue;
      const locations = witnesses.get(id) ?? [];
      locations.push(relative(repositoryRoot, file));
      witnesses.set(id, locations);
    }
  }
  return witnesses;
}

describe('linked intent contract', () => {
  test('active intents have complete independent promises', () => {
    for (const intent of registry.intents.filter((candidate) => candidate.status === 'active')) {
      expect(intent.ears).toMatch(/^While |^When /);
      expect(intent.misreadings.length).toBeGreaterThan(0);
      expect(intent.boundaries.length).toBeGreaterThan(0);
      expect(intent.tests.length).toBeGreaterThan(0);
    }
  });

  test('registry, production, and tests link in both directions', () => {
    const allTypeScript = filesUnder(sourceRoot).filter((file) => file.endsWith('.ts'));
    const productionFiles = allTypeScript.filter((file) => !file.endsWith('.test.ts'));
    const testFiles = allTypeScript.filter((file) => file.endsWith('.test.ts'));
    const codeWitnesses = taggedIds(productionFiles, 'INTENT');
    const testWitnesses = taggedIds(testFiles, 'INTENT-TEST');
    const knownIds = new Set(registry.intents.map((intent) => intent.id));
    const activeIds = new Set(
      registry.intents.filter((intent) => intent.status === 'active').map((intent) => intent.id)
    );

    expect([...activeIds].filter((id) => !codeWitnesses.has(id))).toEqual([]);
    expect([...activeIds].filter((id) => !testWitnesses.has(id))).toEqual([]);
    expect([...codeWitnesses.keys()].filter((id) => !knownIds.has(id))).toEqual([]);
    expect([...testWitnesses.keys()].filter((id) => !knownIds.has(id))).toEqual([]);
  });
});
