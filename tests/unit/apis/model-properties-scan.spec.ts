import { describe, it, expect } from 'vitest';
import {
  createDiffScanner,
  scanNdjsonStream,
  type DiffField,
  type DiffScanOptions,
  type DiffScanResult,
} from '../../../src/apis/model-properties.js';

function makeStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(encoder.encode(chunks[i]));
        i++;
      } else {
        controller.close();
      }
    },
  });
}

describe('scanNdjsonStream — rows through a callback, nothing kept', () => {
  it('hands every row to the callback, across chunk boundaries and a missing final newline', async () => {
    const seen: unknown[] = [];
    const out = await scanNdjsonStream(makeStream(['{"a":1}\n{"a"', ':2}\n\n{"a":3}']), {
      maxBytes: 1_000_000,
      onRow: (row) => {
        seen.push(row);
      },
    });
    expect(seen).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    expect(out).toEqual({ rowsRead: 3, stopped: false });
  });

  it('stops when the callback returns false and does not read the rest', async () => {
    const seen: unknown[] = [];
    const out = await scanNdjsonStream(makeStream(['{"a":1}\n{"a":2}\n', '{"a":3}\n']), {
      maxBytes: 1_000_000,
      onRow: (row) => {
        seen.push(row);
        return seen.length < 2;
      },
    });
    expect(seen).toEqual([{ a: 1 }, { a: 2 }]);
    expect(out).toEqual({ rowsRead: 2, stopped: true });
  });

  it('enforces the byte ceiling while reading', async () => {
    await expect(
      scanNdjsonStream(makeStream(['{"a":1}\n', '{"a":2}\n']), { maxBytes: 10, onRow: () => {} }),
    ).rejects.toThrow(/exceeded the 10-byte cap/);
  });
});

// Field keys as the diff `fields` file gives them: p-hash key → name/category.
const FIELDS = new Map<string, DiffField>([
  ['pName', { key: 'pName', name: 'name', category: '__name__' }],
  ['pCat', { key: 'pCat', name: 'category', category: '__category__' }],
  ['pMark', { key: 'pMark', name: 'Mark', category: 'Identity Data' }],
]);

const changed = (n: number, category: string, changeType?: string): Record<string, unknown> => ({
  type: 'OBJECT_CHANGED',
  ...(changeType ? { changeType } : {}),
  externalId: `e-${n}`,
  props: { pName: `Element ${n}`, pCat: `Revit ${category}`, pMark: 'new' },
  prev: { props: { pName: `Element ${n}`, pCat: `Revit ${category}`, pMark: 'old' } },
});
const added = (n: number, category: string): Record<string, unknown> => ({
  type: 'OBJECT_ADDED',
  externalId: `a-${n}`,
  props: { pName: `Added ${n}`, pCat: `Revit ${category}` },
});
const removed = (n: number, category: string): Record<string, unknown> => ({
  type: 'OBJECT_REMOVED',
  props: null,
  prev: { externalId: `r-${n}`, props: { pName: `Removed ${n}`, pCat: `Revit ${category}` } },
});

/** The live layout of a re-exported model: property-only rows first, added/removed last. */
function reExportRows(): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 40; i++) rows.push(changed(i, i % 2 === 0 ? 'Walls' : 'Doors'));
  rows.splice(7, 0, changed(900, 'Walls', 'Geometry'));
  rows.push(removed(1, 'Walls'), removed(2, 'Floors'), added(1, 'Doors'), added(2, 'Walls'), added(3, 'Walls'));
  return rows;
}

function scan(rows: Array<Record<string, unknown>>, options: DiffScanOptions): DiffScanResult {
  const scanner = createDiffScanner(FIELDS, options);
  for (const row of rows) scanner.add(row);
  return scanner.result(true);
}

describe('createDiffScanner — whole-file counts, bounded detail', () => {
  it('counts every row even when the detail cap is far smaller than the file', () => {
    const out = scan(reExportRows(), { maxElements: 10 });
    expect(out.rowsRead).toBe(46);
    expect(out.matched).toBe(46);
    expect(out.rollup.byCategory).toEqual([
      { category: 'Walls', added: 2, removed: 1, changed: 21, total: 24 },
      { category: 'Doors', added: 1, removed: 0, changed: 20, total: 21 },
      { category: 'Floors', added: 0, removed: 1, changed: 0, total: 1 },
    ]);
    expect(out.rollup.byChangeType).toEqual({ Geometry: 1 });
  });

  it('lists added, removed and geometry-changed rows first although they sit at the end of the file', () => {
    const out = scan(reExportRows(), { maxElements: 10 });
    expect(out.elements).toHaveLength(10);
    expect(out.elements.slice(0, 6).map((e) => `${e.kind}:${e.name}`)).toEqual([
      'CHANGED:Element 900',
      'REMOVED:Removed 1',
      'REMOVED:Removed 2',
      'ADDED:Added 1',
      'ADDED:Added 2',
      'ADDED:Added 3',
    ]);
    // The remaining slots are property-only rows, in file order, with their changes resolved.
    expect(out.elements.slice(6).map((e) => e.name)).toEqual(['Element 0', 'Element 1', 'Element 2', 'Element 3']);
    expect(out.elements[6]?.changes).toEqual([{ field: 'Mark', category: 'Identity Data', prev: 'old', cur: 'new' }]);
    expect(out.structuralOmitted).toBe(0);
  });

  it('reads a removed row from its prev block', () => {
    const out = scan([removed(1, 'Walls')], {});
    expect(out.elements[0]).toMatchObject({ kind: 'REMOVED', name: 'Removed 1', category: 'Walls', externalId: 'r-1' });
  });

  it('applies the category filter to every row before counting and before the cap', () => {
    const out = scan(reExportRows(), { maxElements: 3, categoryFilter: 'floor' });
    expect(out.rowsRead).toBe(46);
    expect(out.matched).toBe(1);
    expect(out.elements.map((e) => e.name)).toEqual(['Removed 2']);
    expect(out.rollup.byCategory).toEqual([{ category: 'Floors', added: 0, removed: 1, changed: 0, total: 1 }]);
  });

  it('says how many added/removed rows did not fit when the cap is smaller than their number', () => {
    const out = scan(reExportRows(), { maxElements: 4 });
    expect(out.elements).toHaveLength(4);
    expect(out.elements.every((e) => e.kind !== 'CHANGED' || e.changeType === 'Geometry')).toBe(true);
    expect(out.structuralOmitted).toBe(2);
    // The counts are still complete.
    expect(out.rollup.byCategory.reduce((n, c) => n + c.added + c.removed, 0)).toBe(5);
  });

  it('carries the reason of an incomplete read', () => {
    const scanner = createDiffScanner(FIELDS, {});
    scanner.add(changed(1, 'Walls'));
    expect(scanner.result(false, 'download timed out after 45s')).toMatchObject({
      complete: false,
      incompleteReason: 'download timed out after 45s',
      rowsRead: 1,
    });
  });
});
