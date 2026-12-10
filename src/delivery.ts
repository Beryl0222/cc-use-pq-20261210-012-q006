import { digest, readReport, readRulesFrom, trace, writeNew } from "./archive.js";
import { observeAsset } from "./bundle.js";
import { clearanceEnd, fields, integer, order, type Medium } from "./catalogue.js";
import { splitReport } from "./copydesk.js";
import { Markup } from "./markup.js";
import { jsonInput } from "./inputs.js";

export interface DeliveryInput {
  report: string;
  catalogue: string;
  manifest: string;
  assets: string;
}

/** One approved public crop. Only its source label and range are published. */
interface Cut {
  article: string;
  passage: string;
  from: number;
  to: number;
  source: string;
  start: number;
  stop: number;
  /** Internal only: the clearance that released this crop. */
  clearance?: string;
}

/** A citation the public delivery does not carry. Internal only. */
interface Withheld {
  article: string;
  passage: string;
  from: number;
  to: number;
  medium?: string;
  start?: number;
  stop?: number;
  reason: string;
  excerpt?: string;
}

type Plan = Awaited<ReturnType<typeof plan>>;

function sortWhere(a: { article: string; passage: string; from: number; to: number },
  b: { article: string; passage: string; from: number; to: number }) {
  return order(a.article, b.article) || order(a.passage, b.passage) || a.from - b.from || a.to - b.to;
}

function citable(row: Cut) {
  return { article: row.article, passage: row.passage, from: row.from, to: row.to,
    source: row.source, start: row.start, stop: row.stop };
}

/**
 * Decide what may face the public during one approval period. A citation is
 * publishable only when it is an approved public placement whose actual crop
 * falls inside a public clearance in force at `cutoff`. Merely being able to
 * read the material is not enough.
 */
async function plan(input: DeliveryInput, cutoff: number) {
  const { checksum, report } = await readReport(input.report);
  integer(cutoff, "delivery cutoff", report.cutoff);
  if (cutoff < report.cutoff) throw new Error("delivery precedes the signed edition");
  const rules = await readRulesFrom(input.catalogue);
  // Clearances are deliberately excluded here: a permission may be recorded or
  // withdrawn late, and that must not retroactively rewrite the immutable
  // catalogue the edition was signed against. That includes the catalogue
  // digest recorded at signoff, so a late clearance change is tolerated while
  // any real media or ownership change is not.
  const signed = report.catalogueBase ?? report.catalogue;
  const base = digest({ book: rules.book, ownership: rules.ownership, media: rules.media });
  if (base !== signed && digest(rules) !== report.catalogue) {
    throw new Error("catalogue changed since signoff");
  }
  const media = new Map<string, Medium>(rules.media.map(row => [row.id, row]));
  const clearances = rules.clearances;
  const { placements, queue } = splitReport(report);
  const cuts: Cut[] = [];
  const withheld: Withheld[] = [];
  for (const row of placements) {
    const where = { article: row.article, passage: row.passage, from: row.from, to: row.to };
    if (row.audience !== "public") {
      withheld.push({ ...where, medium: row.medium, start: row.start, stop: row.stop,
        reason: "internal_audience" });
      continue;
    }
    if (clearances === undefined) {
      cuts.push({ ...where, source: row.medium, start: row.start, stop: row.stop });
      continue;
    }
    const matching = clearances.filter(item => item.medium === row.medium && item.audience === "public" &&
      item.start <= row.start && row.stop <= item.stop).sort((a, b) => order(a.id, b.id));
    const active = matching.filter(item => item.granted <= cutoff && cutoff < clearanceEnd(item));
    if (!active.length) {
      const reason = matching.some(item => item.granted > cutoff) ? "clearance_pending"
        : matching.some(item => clearanceEnd(item) === item.withdrawn) ? "clearance_withdrawn"
          : matching.length ? "clearance_expired" : "no_public_clearance";
      withheld.push({ ...where, medium: row.medium, start: row.start, stop: row.stop, reason });
      continue;
    }
    if (!media.has(row.medium)) {
      withheld.push({ ...where, medium: row.medium, start: row.start, stop: row.stop, reason: "missing_medium" });
      continue;
    }
    cuts.push({ ...where, source: row.medium, start: row.start, stop: row.stop, clearance: active[0].id });
  }
  for (const row of queue) {
    const clearance = row.attempted.map(item => item.status).find(status =>
      status === "no_clearance" || status === "wrong_audience" || status === "outside_clearance" ||
      status.startsWith("clearance_"));
    const reason = clearance === "no_clearance" ? "no_public_clearance"
      : clearance === "outside_clearance" ? "outside_public_clearance"
        : clearance ?? row.reason;
    withheld.push({ article: row.article, passage: row.passage, from: row.from, to: row.to, reason });
  }
  cuts.sort(sortWhere);
  withheld.sort(sortWhere);
  return { checksum, book: report.book, cutoff, reportBody: report, media, cuts, withheld,
    clearances: clearances ?? [] };
}

function deliveryBody(planned: Plan) {
  return { schema: "gazette-delivery/1", book: planned.book, cutoff: planned.cutoff,
    cuts: planned.cuts.map(citable) };
}

/**
 * The public paper deliverable for one approval period. It carries only the
 * approved crop's source label and range: no excerpts, no withheld rows, no
 * clearance descriptions, and no report or catalogue reference through which
 * the other pictures of the same original could be looked up.
 */
export async function publicDelivery(input: DeliveryInput, cutoff: number) {
  return deliveryBody(await plan(input, cutoff));
}

async function seals(planned: Plan, inventory: string) {
  const declared = new Map((planned.reportBody.materials ?? []).map(row => [row.id, row.digest]));
  // Cover every sealed original the signed edition names, plus every medium it
  // actually cites, so a swapped photograph cannot hide behind a crop that was
  // not released.
  const referenced = new Set<string>([
    ...declared.keys(),
    ...planned.cuts.map(row => row.source),
    ...planned.withheld.flatMap(row => row.medium === undefined ? [] : [row.medium]),
  ]);
  const result = [];
  for (const medium of [...referenced].sort(order)) {
    const observation = await observeAsset(inventory, medium);
    const anchor = declared.get(medium);
    result.push({ medium, state: observation.state,
      ...(anchor === undefined ? {} : { sealed: anchor }),
      ...(observation.hash === undefined ? {} : { observed: observation.hash }),
      intact: anchor === undefined || observation.hash === undefined ? null : anchor === observation.hash });
  }
  return result;
}

function excerptOf(original: string, entry: { begin: number; end: number;
  passages: { id: string; begin: number; end: number }[] }, passage: string, from: number, to: number) {
  const rule = entry.passages.find(row => row.id === passage);
  if (!rule) return undefined;
  let text = "";
  const reader = new Markup(mark => {
    if (mark.kind === "text") text += mark.text;
  });
  reader.push(Buffer.from(original).subarray(rule.begin - entry.begin, rule.end - entry.begin));
  reader.finish();
  return Array.from(text).slice(from, to).join("");
}

/**
 * The internal proof of the same public delivery. It uses the complete signed
 * edition, the original photograph and the clearances in force during the
 * approval period, so an in-house reviewer can show why each restricted crop
 * was not released, and can see whether a sealed original has been replaced.
 */
export async function internalAudit(input: DeliveryInput, cutoff: number) {
  const planned = await plan(input, cutoff);
  const found = await seals(planned, input.assets);
  const replacements = found.filter(row => row.intact === false)
    .map(row => ({ medium: row.medium, sealed: row.sealed!, observed: row.observed! }));
  const materials = new Map<string, string>();
  const withheld: Withheld[] = [];
  for (const row of planned.withheld) {
    if (!materials.has(row.article)) {
      const evidence = await trace(input.report, input.manifest, row.article);
      materials.set(row.article, evidence.original);
    }
    const entry = planned.reportBody.articles.find(item => item.article === row.article);
    const quoted = entry === undefined ? undefined
      : excerptOf(materials.get(row.article)!, { begin: entry.edition.begin, end: entry.edition.end,
        passages: entry.passages }, row.passage, row.from, row.to);
    withheld.push({ ...row, ...(quoted === undefined ? {} : { excerpt: quoted }) });
  }
  const authority = planned.clearances.filter(row => row.audience === "public")
    .sort((a, b) => order(a.medium, b.medium) || a.start - b.start || order(a.id, b.id))
    .map(row => ({ id: row.id, medium: row.medium, start: row.start, stop: row.stop,
      audience: row.audience, granted: row.granted,
      ...(row.withdrawn === undefined ? {} : { withdrawn: row.withdrawn }),
      ...(row.expires === undefined ? {} : { expires: row.expires }) }));
  const consistent = replacements.length === 0;
  return {
    schema: "gazette-delivery-audit/1",
    book: planned.book,
    report: planned.checksum,
    delivery: digest(deliveryBody(planned)),
    cutoff: planned.cutoff,
    publicCut: planned.cuts.map(citable),
    withheld,
    original: found,
    authority,
    replacements,
    consistent,
  };
}

export async function issuePublicDelivery(input: DeliveryInput, cutoff: number, output: string) {
  const document = await publicDelivery(input, cutoff);
  const envelope = { checksum: digest(document), delivery: document };
  await writeNew(output, envelope);
  return envelope;
}

export async function issueInternalAudit(input: DeliveryInput, cutoff: number, output: string) {
  const document = await internalAudit(input, cutoff);
  const envelope = { checksum: digest(document), audit: document };
  await writeNew(output, envelope);
  return envelope;
}

export async function verifyPublicDelivery(input: DeliveryInput, saved: string) {
  const record = fields(await jsonInput(saved), ["checksum", "delivery"], "delivery envelope");
  const document = fields(record.delivery, ["schema", "book", "cutoff", "cuts"], "public delivery");
  if (document.schema !== "gazette-delivery/1" || record.checksum !== digest(document)) {
    throw new Error("invalid delivery envelope");
  }
  const expected = await publicDelivery(input, integer(document.cutoff, "delivery cutoff"));
  if (digest(expected) !== record.checksum) throw new Error("public delivery changed");
  return { verified: true, checksum: record.checksum as string };
}

/**
 * Recompute the internal proof for an already-issued public delivery. The two
 * must still describe exactly the same cuts, and no sealed original may have
 * been replaced since signoff.
 */
export async function verifyInternalAudit(input: DeliveryInput, saved: string, delivery: string) {
  const record = fields(await jsonInput(saved), ["checksum", "audit"], "delivery audit");
  const document = fields(record.audit, ["schema", "book", "report", "delivery", "cutoff", "publicCut",
    "withheld", "original", "authority", "replacements", "consistent"], "internal audit");
  if (document.schema !== "gazette-delivery-audit/1" || record.checksum !== digest(document)) {
    throw new Error("invalid audit envelope");
  }
  const published = fields(await jsonInput(delivery), ["checksum", "delivery"], "delivery envelope");
  const publishedBody = fields(published.delivery, ["schema", "book", "cutoff", "cuts"], "public delivery");
  if (published.checksum !== digest(publishedBody)) throw new Error("invalid delivery envelope");
  if (document.delivery !== published.checksum) throw new Error("audit does not cover this delivery");
  const expected = await internalAudit(input, integer(document.cutoff, "delivery cutoff"));
  if (digest(expected) !== record.checksum) throw new Error("internal audit changed");
  if (expected.replacements.length) throw new Error("original medium was replaced");
  return { verified: true, checksum: record.checksum as string, delivery: published.checksum as string };
}

/** Editorial queue: what the public delivery omits, and why, for staff only. */
export async function deliveryQueue(input: DeliveryInput, cutoff: number) {
  const planned = await plan(input, cutoff);
  const counts = new Map<string, number>();
  for (const row of planned.withheld) counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1);
  return {
    book: planned.book,
    cutoff: planned.cutoff,
    publicCuts: planned.cuts.map(citable),
    withheld: planned.withheld,
    totals: [...counts].sort(([a], [b]) => order(a, b)).map(([reason, count]) => ({ reason, count })),
  };
}
