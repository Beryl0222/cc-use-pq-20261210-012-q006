import { clearanceFor, coverage, order, type Clearance, type ClearanceState, type Medium, type Window } from "./catalogue.js";
import type { Audience, Citation } from "./edition.js";
import type { SourceEdition } from "./receipts.js";

export type SelectionStatus = "available" | "missing" | "not_received" | "withdrawn" |
  "wrong_language" | "outside_media" | "missing_coverage" | ClearanceState;

interface Selection {
  id: string;
  status: SelectionStatus;
  gaps: Window[];
  /** Clearance that decided the outcome, when one was consulted. */
  clearance?: string;
}

function candidate(media: ReadonlyMap<string, Medium>, id: string, cite: Citation, language: string,
  cutoff: number, clearances: readonly Clearance[] | undefined): Selection {
  const medium = media.get(id);
  const outcome = (status: SelectionStatus, gaps: Window[] = []): Selection => ({ id, status, gaps });
  if (!medium) return outcome("missing");
  if (medium.received > cutoff) return outcome("not_received");
  if (medium.withdrawn !== undefined && medium.withdrawn <= cutoff) return outcome("withdrawn");
  if (!medium.languages.includes(language)) return outcome("wrong_language");
  if (medium.duration < cite.stop) return outcome("outside_media");
  const gaps = coverage(medium.available, cite);
  if (gaps.length) return outcome("missing_coverage", gaps);
  // A readable medium is not by itself a publication right: a public citation
  // must fall inside a permission granted to the public and in force at the
  // decision time. In-house citations may view the whole frame.
  if (clearances !== undefined && cite.audience === "public") {
    const verdict = clearanceFor(clearances, id, cite.audience, { start: cite.start, stop: cite.stop }, cutoff);
    return { id, status: verdict.state, gaps: [],
      ...(verdict.clearance === undefined ? {} : { clearance: verdict.clearance }) };
  }
  return outcome("available");
}

function conflicting(groups: Map<string, Citation[]>): ReadonlySet<Citation> {
  const result = new Set<Citation>();
  for (const claims of groups.values()) {
    const sorted = claims.slice().sort((a, b) => a.from - b.from || a.to - b.to);
    let longest: Citation | undefined;
    for (const row of sorted) {
      if (longest && row.from < longest.to) {
        result.add(longest);
        result.add(row);
      }
      if (!longest || row.to > longest.to) longest = row;
    }
  }
  return result;
}

interface Finding {
  passage: string;
  from: number;
  to: number;
  audience: Audience;
  status: "approved" | "alternate" | "unresolved" | "bad_passage" | "bad_excerpt" | "clash";
  start: number;
  stop: number;
  location: { begin: number; end: number };
  review: Selection[];
  selected?: string;
  quoted?: string;
}

export function review(source: SourceEdition, media: ReadonlyMap<string, Medium>, cutoff: number,
  clearances?: readonly Clearance[]) {
  const article = source.edition;
  const passages = new Map(article.passages.map(item => [item.id, { row: item, glyphs: Array.from(item.text) }]));
  const outcomes: Finding[] = [];
  const claims = new Map<string, Citation[]>();
  for (const cite of article.citations) {
    const match = passages.get(cite.passage);
    if (!match || cite.to > match.glyphs.length) continue;
    // Overlap disputes are scoped to one audience: an in-house view of another
    // crop does not by itself block the public edition, and vice versa.
    const key = cite.passage + "\u0000" + cite.audience;
    const before = claims.get(key) ?? [];
    before.push(cite);
    claims.set(key, before);
  }
  const overlaps = conflicting(claims);
  for (const cite of article.citations) {
    const p = passages.get(cite.passage);
    const base = { passage: cite.passage, from: cite.from, to: cite.to, start: cite.start, stop: cite.stop,
      audience: cite.audience, location: { begin: cite.begin, end: cite.end }, review: [] as Selection[] };
    if (!p) {
      outcomes.push({ ...base, status: "bad_passage" });
      continue;
    }
    if (cite.to > p.glyphs.length) {
      outcomes.push({ ...base, status: "bad_excerpt" });
      continue;
    }
    const text = p.glyphs.slice(cite.from, cite.to).join("");
    if (overlaps.has(cite)) {
      outcomes.push({ ...base, status: "clash", quoted: text });
      continue;
    }
    const picks = [candidate(media, cite.medium, cite, p.row.language, cutoff, clearances)];
    if (cite.alternate) picks.push(candidate(media, cite.alternate, cite, p.row.language, cutoff, clearances));
    const choice = picks.findIndex(item => item.status === "available");
    outcomes.push({ ...base, status: choice < 0 ? "unresolved" : choice === 0 ? "approved" : "alternate",
      review: picks, quoted: text, ...(choice < 0 ? {} : { selected: picks[choice].id }) });
  }
  return { article: article.article, revision: article.revision, source: source.source,
    edition: { begin: article.begin, end: article.end, checksum: source.checksum },
    passages: article.passages.map(({ id, language, begin, end }) => ({ id, language, begin, end }))
      .sort((a, b) => order(a.id, b.id)), outcomes };
}
