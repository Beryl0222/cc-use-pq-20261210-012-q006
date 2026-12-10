import { isAudience, key, type Audience } from "./edition.js";

export interface Window {
  start: number;
  stop: number;
}

export interface Medium {
  id: string;
  languages: string[];
  duration: number;
  available: Window[];
  received: number;
  withdrawn?: number;
  digest?: string;
}

/**
 * A permission to use one actual crop of a medium for a given audience during
 * an approval period. Public clearances for the same medium may not overlap in
 * time: the paper edition is only ever allowed to publish one crop at a time.
 */
export interface Clearance {
  id: string;
  medium: string;
  start: number;
  stop: number;
  audience: Audience;
  granted: number;
  withdrawn?: number;
  expires?: number;
}

export interface Rules {
  book: string;
  ownership: { article: string; publisher: string }[];
  media: Medium[];
  /**
   * Present only for catalogues that track crop clearances. When it is absent
   * the desk keeps its historical behaviour: a readable medium is publishable.
   * When present, every citation must match an active clearance for its actual
   * crop and its audience.
   */
  clearances?: Clearance[];
}

export function fields(value: unknown, allowed: string[], context: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid " + context);
  const row = value as Record<string, unknown>;
  for (const k of Object.keys(row)) {
    if (!allowed.includes(k)) throw new Error("unknown " + context + " field " + k);
  }
  return row;
}

export function identifier(value: unknown, field: string) {
  if (typeof value !== "string") throw new Error("missing " + field);
  return key(value, field);
}

export function integer(value: unknown, field: string, min = 0, max = 999_999_999): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error("invalid " + field);
  }
  return value;
}

export function rows<T>(value: unknown, limit: number, read: (x: unknown) => T) {
  if (!Array.isArray(value) || value.length > limit) throw new Error("invalid collection");
  return value.map(record => read(record));
}

export function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byId<T>(items: T[], id: (row: T) => string) {
  if (new Set(items.map(id)).size !== items.length) throw new Error("duplicate catalogue identity");
  return items.sort((a, b) => order(id(a), id(b)));
}

export function windows(values: Window[]) {
  const sorted = values.slice().sort((a, b) => a.start - b.start || a.stop - b.stop);
  const combined: Window[] = [];
  for (const window of sorted) {
    const previous = combined.at(-1);
    if (!previous || previous.stop < window.start) combined.push({ ...window });
    else previous.stop = Math.max(previous.stop, window.stop);
  }
  return combined;
}

function medium(value: unknown): Medium {
  const row = fields(value, ["id", "languages", "duration", "available", "received", "withdrawn", "digest"], "medium");
  const duration = integer(row.duration, "duration", 1);
  const received = integer(row.received, "medium receipt");
  const languages = byId(rows(row.languages, 40, x => identifier(x, "language")), x => x);
  if (!languages.length) throw new Error("medium needs a language");
  const raw = rows(row.available, 2000, item => {
    const range = fields(item, ["start", "stop"], "media window");
    const start = integer(range.start, "media window start", 0, duration - 1);
    return { start, stop: integer(range.stop, "media window end", start + 1, duration) };
  });
  if (row.digest !== undefined && (typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest))) {
    throw new Error("invalid medium digest");
  }
  return { id: identifier(row.id, "media id"), languages, duration, available: windows(raw), received,
    ...(row.withdrawn === undefined ? {} : { withdrawn: integer(row.withdrawn, "withdrawal", received) }),
    ...(row.digest === undefined ? {} : { digest: row.digest }) };
}

function clearance(value: unknown, durations: ReadonlyMap<string, number>): Clearance {
  const row = fields(value, ["id", "medium", "start", "stop", "audience", "granted", "withdrawn", "expires"],
    "clearance");
  const medium = identifier(row.medium, "clearance medium");
  const duration = durations.get(medium);
  if (duration === undefined) throw new Error("clearance names an unknown medium");
  const start = integer(row.start, "clearance start", 0, duration - 1);
  const stop = integer(row.stop, "clearance stop", start + 1, duration);
  if (!isAudience(row.audience)) throw new Error("invalid clearance audience");
  const granted = integer(row.granted, "clearance grant");
  return { id: identifier(row.id, "clearance"), medium, start, stop, audience: row.audience, granted,
    ...(row.withdrawn === undefined ? {} : { withdrawn: integer(row.withdrawn, "clearance withdrawal", granted) }),
    ...(row.expires === undefined ? {} : { expires: integer(row.expires, "clearance expiry", granted) }) };
}

/** End of a clearance's approval period, exclusive. */
export function clearanceEnd(clearance: Clearance) {
  return Math.min(clearance.withdrawn ?? Number.POSITIVE_INFINITY,
    clearance.expires ?? Number.POSITIVE_INFINITY);
}

function validateClearances(clearances: Clearance[]) {
  const publicOnes = clearances.filter(row => row.audience === "public")
    .sort((a, b) => order(a.medium, b.medium) || a.granted - b.granted || order(a.id, b.id));
  for (let i = 0; i < publicOnes.length; i++) {
    for (let j = i + 1; j < publicOnes.length; j++) {
      const a = publicOnes[i];
      const b = publicOnes[j];
      if (a.medium !== b.medium) continue;
      if (Math.max(a.granted, b.granted) >= Math.min(clearanceEnd(a), clearanceEnd(b))) continue;
      if (a.start === b.start && a.stop === b.stop) continue;
      throw new Error("overlapping public clearances name different crops");
    }
  }
}

export type ClearanceState = "available" | "no_clearance" | "wrong_audience" | "outside_clearance" |
  "clearance_pending" | "clearance_withdrawn" | "clearance_expired";

function activeAt(row: Clearance, cutoff: number): ClearanceState {
  if (row.granted > cutoff) return "clearance_pending";
  const end = clearanceEnd(row);
  if (end <= cutoff) return row.withdrawn !== undefined && row.withdrawn === end
    ? "clearance_withdrawn" : "clearance_expired";
  return "available";
}

function covers(row: Clearance, crop: Window) {
  return row.start <= crop.start && crop.stop <= row.stop;
}

/**
 * Resolve a citation's actual crop and audience against the permission records
 * that are in force at `cutoff`. A readable medium is not enough: the crop must
 * be inside a clearance granted to that same audience, and the clearance must
 * still be in force at the relevant moment.
 */
export function clearanceFor(clearances: readonly Clearance[], medium: string, audience: Audience,
  crop: Window, cutoff: number): { state: ClearanceState; clearance?: string } {
  const relevant = clearances.filter(row => row.medium === medium && row.audience === audience)
    .sort((a, b) => order(a.id, b.id));
  const states = new Map(relevant.map(row => [row, activeAt(row, cutoff)]));
  const live = relevant.filter(row => states.get(row) === "available");
  const inside = live.filter(row => covers(row, crop));
  if (inside.length) return { state: "available", clearance: inside[0].id };
  if (live.length) return { state: "outside_clearance" };
  for (const state of ["clearance_withdrawn", "clearance_expired", "clearance_pending"] as const) {
    const found = relevant.find(row => states.get(row) === state);
    if (found) return { state, clearance: found.id };
  }
  const otherAudience = clearances.some(row => row.medium === medium && row.audience !== audience &&
    activeAt(row, cutoff) === "available" && covers(row, crop));
  return { state: otherAudience ? "wrong_audience" : "no_clearance" };
}

export function readRules(value: unknown): Rules {
  const rule = fields(value, ["book", "ownership", "media", "clearances"], "catalogue");
  const ownership = byId(rows(rule.ownership, 800, item => {
    const row = fields(item, ["article", "publisher"], "ownership");
    return { article: identifier(row.article, "article"), publisher: identifier(row.publisher, "publisher") };
  }), item => item.article);
  const media = byId(rows(rule.media, 4000, medium), item => item.id);
  const durations = new Map(media.map(row => [row.id, row.duration]));
  const clearances = rule.clearances === undefined ? undefined
    : byId(rows(rule.clearances, 8000, item => clearance(item, durations)), item => item.id);
  if (clearances) validateClearances(clearances);
  return { book: identifier(rule.book, "book"), ownership, media,
    ...(clearances === undefined ? {} : { clearances }) };
}

export function coverage(available: readonly Window[], wanted: Window) {
  const gaps: Window[] = [];
  let cursor = wanted.start;
  for (const range of available) {
    if (range.stop <= cursor || range.start >= wanted.stop) continue;
    if (cursor < range.start) gaps.push({ start: cursor, stop: range.start });
    cursor = Math.max(cursor, Math.min(range.stop, wanted.stop));
    if (cursor === wanted.stop) break;
  }
  if (cursor < wanted.stop) gaps.push({ start: cursor, stop: wanted.stop });
  return gaps;
}
