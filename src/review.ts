import { coverage, order, type Medium, type Window } from "./catalogue.js";
import type { Citation } from "./edition.js";
import type { SourceEdition } from "./receipts.js";

interface Selection {
  id: string;
  status: "available" | "missing" | "not_received" | "withdrawn" | "wrong_language" | "outside_media" | "missing_coverage";
  gaps: Window[];
  clearance: Window[];
}

function candidate(media: ReadonlyMap<string, Medium>, id: string, cite: Citation, language: string, cutoff: number): Selection {
  const medium = media.get(id);
  const outcome = (status: Selection["status"], gaps: Window[] = [], clearance: Window[] = []) =>
    ({ id, status, gaps, clearance });
  if (!medium) return outcome("missing");
  if (medium.received > cutoff) return outcome("not_received");
  if (medium.withdrawn !== undefined && medium.withdrawn <= cutoff) return outcome("withdrawn");
  if (!medium.languages.includes(language)) return outcome("wrong_language");
  if (medium.duration < cite.stop) return outcome("outside_media");
  const gaps = coverage(medium.available, cite);
  if (gaps.length) return outcome("missing_coverage", gaps);
  return outcome("available", [], coverage(medium.cleared, cite));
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
  status: "approved" | "alternate" | "restricted" | "unresolved" | "bad_passage" | "bad_excerpt" | "clash";
  start: number;
  stop: number;
  location: { begin: number; end: number };
  review: Selection[];
  selected?: string;
  quoted?: string;
  clearance?: Window[];
}

export function review(source: SourceEdition, media: ReadonlyMap<string, Medium>, cutoff: number) {
  const article = source.edition;
  const passages = new Map(article.passages.map(item => [item.id, { row: item, glyphs: Array.from(item.text) }]));
  const outcomes: Finding[] = [];
  const claims = new Map<string, Citation[]>();
  for (const cite of article.citations) {
    const match = passages.get(cite.passage);
    if (!match || cite.to > match.glyphs.length) continue;
    const before = claims.get(cite.passage) ?? [];
    before.push(cite);
    claims.set(cite.passage, before);
  }
  const overlaps = conflicting(claims);
  for (const cite of article.citations) {
    const p = passages.get(cite.passage);
    const base = { passage: cite.passage, from: cite.from, to: cite.to, start: cite.start, stop: cite.stop,
      location: { begin: cite.begin, end: cite.end }, review: [] as Selection[] };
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
    const picks = [candidate(media, cite.medium, cite, p.row.language, cutoff)];
    if (cite.alternate) picks.push(candidate(media, cite.alternate, cite, p.row.language, cutoff));
    const open = picks.findIndex(item => item.status === "available" && item.clearance.length === 0);
    if (open >= 0) {
      outcomes.push({ ...base, status: open === 0 ? "approved" : "alternate",
        review: picks, quoted: text, selected: picks[open].id });
      continue;
    }
    const internal = picks.findIndex(item => item.status === "available");
    if (internal >= 0) {
      outcomes.push({ ...base, status: "restricted", review: picks, quoted: text,
        selected: picks[internal].id, clearance: picks[internal].clearance });
      continue;
    }
    outcomes.push({ ...base, status: "unresolved", review: picks, quoted: text });
  }
  return { article: article.article, revision: article.revision, source: source.source,
    edition: { begin: article.begin, end: article.end, checksum: source.checksum },
    passages: article.passages.map(({ id, language, begin, end }) => ({ id, language, begin, end }))
      .sort((a, b) => order(a.id, b.id)), outcomes };
}
