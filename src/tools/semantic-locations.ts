import type { DocumentSymbol, Position, SymbolInformation } from '../types.js';

export type EnclosingSymbol = {
  name: string;
  kind: number;
  range: {
    start: Position;
    end: Position;
  };
  depth: number;
};

function comparePositions(left: Position, right: Position): number {
  return left.line === right.line ? left.character - right.character : left.line - right.line;
}

function containsPosition(range: { start: Position; end: Position }, position: Position): boolean {
  return comparePositions(range.start, position) <= 0 && comparePositions(position, range.end) < 0;
}

function rangeExtent(range: { start: Position; end: Position }): number {
  return (
    (range.end.line - range.start.line) * 1_000_000 + (range.end.character - range.start.character)
  );
}

function documentSymbolCandidates(
  symbols: DocumentSymbol[],
  position: Position,
  depth = 0
): EnclosingSymbol[] {
  const candidates: EnclosingSymbol[] = [];

  for (const symbol of symbols) {
    if (!containsPosition(symbol.range, position)) continue;
    candidates.push({
      name: symbol.name,
      kind: symbol.kind,
      range: symbol.range,
      depth,
    });
    candidates.push(...documentSymbolCandidates(symbol.children ?? [], position, depth + 1));
  }

  return candidates;
}

function isDocumentSymbolArray(
  symbols: DocumentSymbol[] | SymbolInformation[]
): symbols is DocumentSymbol[] {
  const first = symbols[0];
  return first !== undefined && 'selectionRange' in first;
}

export function enclosingSymbolAt(
  symbols: DocumentSymbol[] | SymbolInformation[],
  position: Position
): EnclosingSymbol | undefined {
  const candidates = isDocumentSymbolArray(symbols)
    ? documentSymbolCandidates(symbols, position)
    : symbols
        .filter((symbol) => containsPosition(symbol.location.range, position))
        .map((symbol) => ({
          name: symbol.name,
          kind: symbol.kind,
          range: symbol.location.range,
          depth: 0,
        }));

  return candidates.sort(
    (left, right) => right.depth - left.depth || rangeExtent(left.range) - rangeExtent(right.range)
  )[0];
}
