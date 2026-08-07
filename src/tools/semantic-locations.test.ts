import { describe, expect, it } from 'bun:test';
import { type DocumentSymbol, type SymbolInformation, SymbolKind } from '../types.js';
import { enclosingSymbolAt } from './semantic-locations.js';

const range = (startLine: number, endLine: number) => ({
  start: { line: startLine, character: 0 },
  end: { line: endLine, character: 99 },
});

describe('enclosingSymbolAt', () => {
  it('returns the deepest containing hierarchical symbol', () => {
    const symbols: DocumentSymbol[] = [
      {
        name: 'outer',
        kind: SymbolKind.Function,
        range: range(0, 20),
        selectionRange: range(0, 0),
        children: [
          {
            name: 'inner',
            kind: SymbolKind.Function,
            range: range(5, 10),
            selectionRange: range(5, 5),
          },
        ],
      },
    ];

    expect(enclosingSymbolAt(symbols, { line: 7, character: 3 })).toMatchObject({
      name: 'inner',
      kind: SymbolKind.Function,
      depth: 1,
    });
  });

  it('returns the smallest containing flat symbol', () => {
    const symbols: SymbolInformation[] = [
      {
        name: 'namespace',
        kind: SymbolKind.Namespace,
        location: { uri: 'file:///tmp/example.clj', range: range(0, 30) },
      },
      {
        name: 'handler',
        kind: SymbolKind.Function,
        location: { uri: 'file:///tmp/example.clj', range: range(8, 12) },
      },
    ];

    expect(enclosingSymbolAt(symbols, { line: 10, character: 4 })).toMatchObject({
      name: 'handler',
      kind: SymbolKind.Function,
    });
  });

  it('includes the start and excludes the end of an LSP range', () => {
    const symbols: DocumentSymbol[] = [
      {
        name: 'boundary',
        kind: SymbolKind.Function,
        range: range(3, 5),
        selectionRange: range(3, 3),
      },
    ];

    expect(enclosingSymbolAt(symbols, { line: 3, character: 0 })?.name).toBe('boundary');
    expect(enclosingSymbolAt(symbols, { line: 5, character: 99 })).toBeUndefined();
  });

  it('returns undefined outside every symbol or for an empty result', () => {
    const symbols: DocumentSymbol[] = [
      {
        name: 'only',
        kind: SymbolKind.Function,
        range: range(3, 5),
        selectionRange: range(3, 3),
      },
    ];

    expect(enclosingSymbolAt(symbols, { line: 8, character: 0 })).toBeUndefined();
    expect(enclosingSymbolAt([], { line: 0, character: 0 })).toBeUndefined();
  });
});
