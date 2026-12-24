import { pathSegment } from '../utils/path-segment.js';
import { apsRequest } from '../http/client.js';
import type { AuthProvider } from '../auth/index.js';
import { stripBPrefix } from '../utils/project-id.js';
import { assertAllowedUrl } from '../utils/url-guard.js';

// ── Model Properties API (index v2) — version diff ──────────────────────────────
//
// The backend of ACC's "Compare Versions" feature. Given two versions of the SAME
// file lineage it computes, server-side, which design elements were added / removed /
// modified between them — including whether a change is a transform (move/rotate) or a
// geometry change, plus every property value before/after. No viewer needed.
//
// Flow (verified live with SSA — 3LO is NOT required):
//   1. POST  /construction/index/v2/projects/{pid}/diffs:batch-status   → diffId (async)
//   2. GET   /construction/index/v2/projects/{pid}/diffs/{diffId}        → poll until FINISHED
//   3. GET   .../diffs/{diffId}/fields       (NDJSON: p-hash key → human name/category)
//      GET   .../diffs/{diffId}/properties   (NDJSON: one row per changed element)
//
// Requirement: element IDs must be STABLE between the two versions (same design objects)
// — true for consecutive Revit/DWG/NWC/IFC versions of one file.

const APS_BASE = 'https://developer.api.autodesk.com';

export interface DiffStats {
  added: number;
  removed: number;
  modified: number;
}

export interface VersionDiffStatus {
  diffId: string;
  /** PROCESSING | FINISHED | FAILED (raw MP state string). */
  state: string;
  stats?: DiffStats;
  manifestUrl?: string;
  fieldsUrl?: string;
  propertiesUrl?: string;
  prevVersionUrns: string[];
  curVersionUrns: string[];
}

interface RawDiffRecord {
  diffId: string;
  state: string;
  stats?: DiffStats;
  manifestUrl?: string;
  fieldsUrl?: string;
  propertiesUrl?: string;
  prevVersionUrns?: string[];
  curVersionUrns?: string[];
}

function toStatus(r: RawDiffRecord): VersionDiffStatus {
  const out: VersionDiffStatus = {
    diffId: r.diffId,
    state: r.state,
    prevVersionUrns: r.prevVersionUrns ?? [],
    curVersionUrns: r.curVersionUrns ?? [],
  };
  if (r.stats) out.stats = r.stats;
  if (r.manifestUrl) out.manifestUrl = r.manifestUrl;
  if (r.fieldsUrl) out.fieldsUrl = r.fieldsUrl;
  if (r.propertiesUrl) out.propertiesUrl = r.propertiesUrl;
  return out;
}

/** Kick off (or look up — the call is idempotent per version pair) a version diff. */
export async function createVersionDiff(
  auth: AuthProvider,
  projectId: string,
  prevVersionUrn: string,
  curVersionUrn: string,
): Promise<VersionDiffStatus> {
  const pid = stripBPrefix(projectId);
  const resp = await apsRequest<{ diffs: RawDiffRecord[] }>(
    auth,
    `/construction/index/v2/projects/${pathSegment(pid)}/diffs:batch-status`,
    {
      baseUrl: APS_BASE,
      method: 'POST',
      body: { diffs: [{ prevVersionUrn, curVersionUrn }] },
      // Idempotent per version pair — a repeated call returns the same cached diffId, so
      // retrying a 5xx here cannot create a duplicate.
      retryOn5xx: true,
    },
  );
  const rec = resp.diffs?.[0];
  if (!rec) throw new Error('Model Properties diff returned an empty response.');
  return toStatus(rec);
}

/** Poll a diff by id. */
export async function getVersionDiff(
  auth: AuthProvider,
  projectId: string,
  diffId: string,
): Promise<VersionDiffStatus> {
  const pid = stripBPrefix(projectId);
  const rec = await apsRequest<RawDiffRecord>(
    auth,
    `/construction/index/v2/projects/${pathSegment(pid)}/diffs/${pathSegment(diffId)}`,
    { baseUrl: APS_BASE },
  );
  return toStatus(rec);
}

// ── NDJSON downloads (fields + properties) ──────────────────────────────────────
//
// The Fly instance this server runs on has only 256MB RAM (see fly.toml). These downloads
// used to `await r.text()` the WHOLE response before parsing a single line, and `properties`
// applied `maxElements` only after every row was already parsed — the cap did nothing for
// peak memory. Both are now bounded:
//   - a hard fetch timeout (a stalled download must not pin the connection/memory forever)
//   - a byte cap enforced WHILE reading (Content-Length is checked up front when present,
//     but it's optional/spoofable, so bytes are also counted per chunk as they arrive)
//   - line-at-a-time streaming parse, so a `maxLines` cap (used for the `maxElements`
//     property cap) stops the download itself instead of trimming an already-parsed array

/** Regular JSON round-trip calls use 30s (see http/client.ts); these are file downloads that
 *  can run to several MB, so they get more headroom — but still bounded, since a stalled
 *  connection must not hold memory/sockets open indefinitely on a 256MB instance. */
const NDJSON_FETCH_TIMEOUT_MS = 45_000;

/** Hard cap on bytes read from an NDJSON response. `maxElements` (default 2000) already stops
 *  the `properties` download early in the common case; this is the backstop for the `fields`
 *  download (which has no element cap) and for any pathological response. 25MiB of NDJSON text
 *  can expand to several times that once parsed into JS objects (V8 object overhead), so this
 *  is sized to leave headroom on the 256MB box even in the worst case. */
const MAX_NDJSON_RESPONSE_BYTES = 25 * 1024 * 1024;

/** Parse a decoded chunk into complete lines plus a leftover partial line ("carry") — a chunk
 *  boundary can split a JSON row in half, so the tail is held back and prefixed onto the next
 *  chunk before splitting again. Pure and unit-tested independent of any network stream. */
function splitNdjsonLines(carry: string, chunkText: string): { lines: string[]; carry: string } {
  const parts = (carry + chunkText).split(/\r?\n/);
  const nextCarry = parts.pop() ?? '';
  return { lines: parts, carry: nextCarry };
}

/** Byte ceiling for a scan that keeps no rows (see `scanNdjsonStream`). Memory does not grow
 *  with the bytes read there, so this only stops a response that never ends; the fetch timeout
 *  is what bounds a slow one. A re-exported 25 000-element model produced a 47MB diff file. */
const MAX_NDJSON_SCAN_BYTES = 512 * 1024 * 1024;

interface NdjsonReadResult {
  rows: Record<string, unknown>[];
  /** True if reading stopped early because `maxLines` was reached (stream may have more). */
  truncated: boolean;
}

/**
 * Stream NDJSON through a callback, one parsed row at a time, keeping nothing: decode → split
 * into lines → parse → `onRow`. Memory stays flat whatever the response size, so a caller can
 * walk a file far larger than it could hold. `onRow` returning `false` stops the read and
 * cancels the stream. `maxBytes` is enforced on the raw bytes as they arrive. Exported for
 * unit testing with a synthetic ReadableStream.
 */
export async function scanNdjsonStream(
  body: ReadableStream<Uint8Array>,
  options: { maxBytes: number; onRow: (row: Record<string, unknown>) => boolean | void },
): Promise<{ rowsRead: number; stopped: boolean }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let carry = '';
  let bytesRead = 0;
  let rowsRead = 0;
  let stopped = false;

  try {
    while (!stopped) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > options.maxBytes) {
        throw new Error(
          `Model Properties download exceeded the ${options.maxBytes}-byte cap (aborted after ${bytesRead} bytes) — refusing to keep buffering.`,
        );
      }
      const { lines, carry: nextCarry } = splitNdjsonLines(carry, decoder.decode(value, { stream: true }));
      carry = nextCarry;
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        rowsRead++;
        if (options.onRow(JSON.parse(t) as Record<string, unknown>) === false) {
          stopped = true;
          break;
        }
      }
    }
    if (!stopped) {
      // The stream is finished, so the last row cannot "stop" anything.
      const t = carry.trim();
      if (t) {
        rowsRead++;
        options.onRow(JSON.parse(t) as Record<string, unknown>);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  if (stopped) {
    // The caller has what it needs — release the connection instead of draining the rest.
    await reader.cancel().catch(() => {});
  } else {
    reader.releaseLock();
  }
  return { rowsRead, stopped };
}

/**
 * Stream-parse NDJSON from a Web ReadableStream: decode → split into lines → parse each line
 * immediately, stopping as soon as `maxLines` rows have been collected (cancelling the
 * underlying reader instead of continuing to buffer). Also enforces `maxBytes` on the raw
 * bytes read so far, independent of any Content-Length header. Exported for unit testing with
 * a synthetic ReadableStream — no network involved.
 */
export async function readNdjsonStream(
  body: ReadableStream<Uint8Array>,
  options: { maxLines?: number; maxBytes: number },
): Promise<NdjsonReadResult> {
  const rows: Record<string, unknown>[] = [];
  const { stopped } = await scanNdjsonStream(body, {
    maxBytes: options.maxBytes,
    onRow: (row) => {
      rows.push(row);
      return !(options.maxLines !== undefined && rows.length >= options.maxLines);
    },
  });
  return { rows, truncated: stopped };
}

/** Open an NDJSON download: bearer to the declared APS host only, with the fetch timeout. */
async function openNdjson(auth: AuthProvider, url: string): Promise<Response> {
  // Bearer goes only to the declared APS host — never to an arbitrary URL from a response.
  assertAllowedUrl(url, { exactHosts: ['developer.api.autodesk.com'] });
  const token = await auth.getAccessToken();
  let r: Response;
  try {
    r = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(NDJSON_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`Model Properties download timed out after ${NDJSON_FETCH_TIMEOUT_MS}ms: ${url}`);
    }
    throw err;
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`Model Properties download failed ${r.status}: ${body.slice(0, 200)}`);
  }
  return r;
}

async function fetchNdjson(
  auth: AuthProvider,
  url: string,
  options: { maxLines?: number } = {},
): Promise<Record<string, unknown>[]> {
  const r = await openNdjson(auth, url);
  const contentLength = r.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_NDJSON_RESPONSE_BYTES) {
    throw new Error(
      `Model Properties download declares ${contentLength} bytes, exceeding the ${MAX_NDJSON_RESPONSE_BYTES}-byte cap — refusing to download.`,
    );
  }
  if (!r.body) return [];
  const { rows } = await readNdjsonStream(r.body, {
    ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
    maxBytes: MAX_NDJSON_RESPONSE_BYTES,
  });
  return rows;
}

export interface DiffField {
  key: string;
  name: string;
  category: string;
}

/** Download the fields index → map of p-hash key → {name, category}. */
export async function downloadDiffFields(
  auth: AuthProvider,
  fieldsUrl: string,
): Promise<Map<string, DiffField>> {
  const rows = await fetchNdjson(auth, fieldsUrl);
  const map = new Map<string, DiffField>();
  for (const r of rows) {
    const key = r['key'] as string | undefined;
    if (!key) continue;
    map.set(key, {
      key,
      name: (r['name'] as string) ?? key,
      category: (r['category'] as string) ?? '',
    });
  }
  return map;
}

export type DiffChangeKind = 'ADDED' | 'REMOVED' | 'CHANGED';

/** A single parameter whose value differs between the two versions. */
export interface PropChange {
  field: string;
  category: string;
  prev: unknown;
  cur: unknown;
}

export interface DiffElement {
  /** Normalized change kind. */
  kind: DiffChangeKind;
  /** Raw MP changeType for CHANGED rows — e.g. "Transform" (moved/rotated) or "Geometry". */
  changeType?: string;
  category?: string;
  name?: string;
  externalId?: string;
  /** Viewer dbId (lmv) — anchor for pinning / viewer highlight. */
  lmvId?: number;
  svf2Id?: number;
  /** For CHANGED rows: the parameters whose value changed (old → new). */
  changes?: PropChange[];
}

// Internal MP field-categories to ignore when diffing property values (graph plumbing,
// not user-meaningful). __name__ (rename) and __category__ (recategorize) are KEPT.
const INTERNAL_CATEGORY_SKIP = new Set([
  '__parent__', '__instanceof__', '__hastable__', '__viewable_in__',
  '__externalref__', '__document__', '__hyperlink__', '__node_flags__',
]);

/** Diff cur vs prev property maps → the list of changed parameters, resolved to human names. */
function computeChanges(
  cur: Record<string, unknown>,
  prev: Record<string, unknown>,
  fields: Map<string, DiffField>,
  cap = 25,
): PropChange[] {
  const out: PropChange[] = [];
  for (const [key, curVal] of Object.entries(cur)) {
    if (out.length >= cap) break;
    if (!(key in prev)) continue;
    const prevVal = prev[key];
    if (asStr(prevVal) === asStr(curVal)) continue;
    const f = fields.get(key);
    if (f && INTERNAL_CATEGORY_SKIP.has(f.category)) continue;
    out.push({
      field: f?.name ?? key,
      category: f?.category ?? '',
      prev: prevVal,
      cur: curVal,
    });
  }
  return out;
}

const KIND_MAP: Record<string, DiffChangeKind> = {
  OBJECT_ADDED: 'ADDED',
  OBJECT_REMOVED: 'REMOVED',
  OBJECT_CHANGED: 'CHANGED',
};

function findKey(fields: Map<string, DiffField>, pred: (f: DiffField) => boolean): string | undefined {
  for (const f of fields.values()) if (pred(f)) return f.key;
  return undefined;
}

/** Stringify a scalar prop value; objects are JSON-encoded rather than "[object Object]". */
function asStr(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v) ?? '';
}

/**
 * Download the per-element diff rows and resolve each into a compact DiffElement,
 * using the fields map to turn p-hash keys into name/category.
 */
export async function downloadDiffProperties(
  auth: AuthProvider,
  propertiesUrl: string,
  fields: Map<string, DiffField>,
  maxElements = 2000,
): Promise<DiffElement[]> {
  // maxLines stops the download itself at maxElements rows — it does not parse the rest of
  // the response and then trim, which is what let peak memory scale with the full model.
  const rows = await fetchNdjson(auth, propertiesUrl, { maxLines: maxElements });

  const keys = diffRowKeys(fields);
  return rows.map((row) => resolveDiffRow(row, fields, keys));
}

interface DiffRowKeys {
  nameKey: string | undefined;
  catKey: string | undefined;
}

/** The name/category keys are internal fields, stable across models. */
function diffRowKeys(fields: Map<string, DiffField>): DiffRowKeys {
  return {
    nameKey: findKey(fields, (f) => f.category === '__name__'),
    catKey: findKey(fields, (f) => f.category === '__category__'),
  };
}

/** Resolve one raw diff row into a DiffElement. `withChanges: false` skips the per-parameter
 *  comparison, for rows that are only counted. */
function resolveDiffRow(
  row: Record<string, unknown>,
  fields: Map<string, DiffField>,
  { nameKey, catKey }: DiffRowKeys,
  withChanges = true,
): DiffElement {
  const rawType = row['type'] as string | undefined;
  const kind = (rawType ? KIND_MAP[rawType] : undefined) ?? 'CHANGED';

  // OBJECT_REMOVED rows carry props:null — the element's data lives under `prev`.
  const prev = row['prev'] as Record<string, unknown> | undefined;
  const curProps = (row['props'] as Record<string, unknown> | null) ?? {};
  const prevProps = (prev?.['props'] as Record<string, unknown> | null) ?? {};
  const props = Object.keys(curProps).length > 0 ? curProps : prevProps;

  const el: DiffElement = { kind };
  const ct = row['changeType'];
  if (typeof ct === 'string') el.changeType = ct;
  // OBJECT_REMOVED rows may carry the id only under `prev`, like their props.
  const eid = row['externalId'] ?? prev?.['externalId'];
  if (typeof eid === 'string') el.externalId = eid;
  const lmv = row['lmvId'] ?? prev?.['lmvId'];
  if (typeof lmv === 'number') el.lmvId = lmv;
  const s2 = row['svf2Id'];
  if (typeof s2 === 'number') el.svf2Id = s2;

  if (nameKey && props[nameKey] != null) el.name = asStr(props[nameKey]);
  if (catKey && props[catKey] != null) {
    // The internal __category__ value is prefixed, e.g. "Revit Walls" → "Walls".
    el.category = asStr(props[catKey]).replace(/^Revit\s+/i, '');
  }

  // For CHANGED rows, surface which parameters actually changed (old → new).
  if (withChanges && kind === 'CHANGED' && Object.keys(prevProps).length > 0) {
    const changes = computeChanges(curProps, prevProps, fields);
    if (changes.length > 0) el.changes = changes;
  }
  return el;
}

// ── Whole-file scan ─────────────────────────────────────────────────────────────
//
// `downloadDiffProperties` stops at `maxElements` rows. On a re-exported model nearly every
// element is a CHANGED row and the file lists those first: in a live 25 417-row diff the 45
// removed and 53 added rows were the LAST 98 lines, so a 5 000-row read saw none of them and
// its category counts described a fifth of the file. The scan below walks every row, counts
// all of them, and keeps only a bounded list of the ones worth reading in detail.

/** A row a reviewer has to look at: it appeared, disappeared, moved, or changed shape. */
function isStructuralChange(el: DiffElement): boolean {
  return el.kind !== 'CHANGED' || el.changeType === 'Transform' || el.changeType === 'Geometry';
}

export interface DiffScanOptions {
  /** Cap on the elements kept in detail. Defaults to 2000. */
  maxElements?: number;
  /** Case-insensitive substring on the element category; applied to every row before counting. */
  categoryFilter?: string;
}

export interface DiffScanResult {
  /**
   * At most `maxElements` elements: added, removed, moved and geometry-changed ones first,
   * then property-only changes, each group in file order.
   */
  elements: DiffElement[];
  /** Counts over every matching row that was read, not just `elements`. */
  rollup: DiffRollup;
  /** Rows read from the file. */
  rowsRead: number;
  /** Rows that passed `categoryFilter` (equals `rowsRead` without one). */
  matched: number;
  /** Added / removed / moved / geometry-changed rows that did not fit in `elements`. */
  structuralOmitted: number;
  /** False when the read stopped before the end of the file. */
  complete: boolean;
  /** Why the read stopped early, when `complete` is false. */
  incompleteReason?: string;
}

/**
 * Accumulates diff rows one at a time. Pure — the unit tests feed it rows directly. Memory is
 * bounded by `maxElements` (two lists of at most that length), not by the number of rows.
 */
export function createDiffScanner(
  fields: Map<string, DiffField>,
  options: DiffScanOptions = {},
): { add: (row: Record<string, unknown>) => void; result: (complete: boolean, reason?: string) => DiffScanResult } {
  const maxElements = options.maxElements ?? 2000;
  const filter = options.categoryFilter?.toLowerCase();
  const keys = diffRowKeys(fields);
  const acc = newRollupAccumulator();
  const structural: DiffElement[] = [];
  const propertyOnly: DiffElement[] = [];
  let rowsRead = 0;
  let matched = 0;
  let structuralOmitted = 0;

  return {
    add(row) {
      rowsRead++;
      // Resolve without the parameter comparison first: most rows are only counted.
      const light = resolveDiffRow(row, fields, keys, false);
      if (filter && !(light.category ?? '').toLowerCase().includes(filter)) return;
      matched++;
      addToRollup(acc, light);
      if (isStructuralChange(light)) {
        if (structural.length < maxElements) structural.push(resolveDiffRow(row, fields, keys));
        else structuralOmitted++;
      } else if (propertyOnly.length < maxElements) {
        propertyOnly.push(resolveDiffRow(row, fields, keys));
      }
    },
    result(complete, reason) {
      const elements = structural.concat(propertyOnly.slice(0, maxElements - structural.length));
      return {
        elements,
        rollup: finishRollup(acc),
        rowsRead,
        matched,
        structuralOmitted,
        complete,
        ...(reason !== undefined ? { incompleteReason: reason } : {}),
      };
    },
  };
}

/**
 * Walk the whole per-element diff file: every row is counted into the rollup, and a bounded
 * list of elements is kept in detail (see `DiffScanResult.elements`). A read that stops early
 * (timeout, byte ceiling) after some rows returns what it has with `complete: false` rather
 * than throwing, so the caller can say the counts are partial.
 */
export async function scanDiffProperties(
  auth: AuthProvider,
  propertiesUrl: string,
  fields: Map<string, DiffField>,
  options: DiffScanOptions = {},
): Promise<DiffScanResult> {
  const scanner = createDiffScanner(fields, options);
  const r = await openNdjson(auth, propertiesUrl);
  if (!r.body) return scanner.result(true);
  let rows = 0;
  try {
    await scanNdjsonStream(r.body, {
      maxBytes: MAX_NDJSON_SCAN_BYTES,
      onRow: (row) => {
        rows++;
        scanner.add(row);
      },
    });
  } catch (err) {
    if (rows === 0) throw err;
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return scanner.result(
      false,
      timedOut ? `download timed out after ${NDJSON_FETCH_TIMEOUT_MS / 1000}s` : err instanceof Error ? err.message : String(err),
    );
  }
  return scanner.result(true);
}

export interface DiffCategoryRollup {
  category: string;
  added: number;
  removed: number;
  changed: number;
  total: number;
}

export interface DiffRollup {
  byCategory: DiffCategoryRollup[];
  /** Distribution of CHANGED rows by changeType (Transform / Geometry / …). */
  byChangeType: Record<string, number>;
}

/** Roll up resolved diff elements by category and by change type — the routing signal for alerts. */
export function rollupDiff(elements: DiffElement[]): DiffRollup {
  const acc = newRollupAccumulator();
  for (const el of elements) addToRollup(acc, el);
  return finishRollup(acc);
}

interface RollupAccumulator {
  cats: Map<string, DiffCategoryRollup>;
  byChangeType: Record<string, number>;
}

function newRollupAccumulator(): RollupAccumulator {
  return { cats: new Map(), byChangeType: {} };
}

function addToRollup(acc: RollupAccumulator, el: DiffElement): void {
  const cat = el.category ?? '(uncategorized)';
  let c = acc.cats.get(cat);
  if (!c) {
    c = { category: cat, added: 0, removed: 0, changed: 0, total: 0 };
    acc.cats.set(cat, c);
  }
  if (el.kind === 'ADDED') c.added++;
  else if (el.kind === 'REMOVED') c.removed++;
  else c.changed++;
  c.total++;

  if (el.kind === 'CHANGED' && el.changeType) {
    acc.byChangeType[el.changeType] = (acc.byChangeType[el.changeType] ?? 0) + 1;
  }
}

function finishRollup(acc: RollupAccumulator): DiffRollup {
  const byCategory = Array.from(acc.cats.values()).sort((a, b) => b.total - a.total);
  return { byCategory, byChangeType: acc.byChangeType };
}
