import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { issue } from "../src/archive.js";
import { readRules } from "../src/catalogue.js";
import { deliveryQueue, internalAudit, issueInternalAudit, issuePublicDelivery, publicDelivery,
  verifyInternalAudit, verifyPublicDelivery } from "../src/delivery.js";
import { jsonInput } from "../src/inputs.js";
import { sha } from "../src/receipts.js";
import { catalogue, fixture } from "./fixture.js";

// One photograph, two crops: the public paper may print the near crop; the
// reading room may view the far crop in-house. The bytes are whole-frame.
const publicCite = '<cite passage="Lead" from="1" to="4" media="Photo" start="10" stop="20" audience="public"/>';
const internalCite = '<cite passage="Lead" from="1" to="3" media="Photo" start="40" stop="50" audience="internal"/>';
const source = '<article id="Canal" revision="1" received="10" publisher="Council">'
  + '<passage id="Lead" lang="zh">望巷𠀀桥</passage>' + publicCite + internalCite + "</article>";

async function photoFixture(clearances: object[] = [
  { id: "NearPublic", medium: "Photo", start: 10, stop: 20, audience: "public", granted: 15 },
]) {
  const w = await fixture();
  await writeFile(w.get("old.xml"), source);
  const photo = Buffer.from("whole-photograph-bytes");
  await writeFile(w.get("photo.bin"), photo);
  await writeFile(w.get("spare.bin"), Buffer.from("spare-bytes"));
  await w.json("assets.json", { assets: [
    { id: "Photo", file: "photo.bin", length: photo.length, hash: sha(photo) },
    { id: "Spare", file: "spare.bin", length: 11, hash: sha(Buffer.from("spare-bytes")) },
  ] });
  await w.json("catalogue.json", {
    ...catalogue,
    media: [
      { id: "Photo", languages: ["zh"], duration: 100, received: 0,
        available: [{ start: 0, stop: 100 }], digest: sha(photo) },
      { id: "Spare", languages: ["zh"], duration: 80, received: 5, available: [{ start: 0, stop: 80 }] },
    ],
    clearances,
  });
  const report = w.get("report.json");
  await issue(w.inputs, 22, report);
  const input = { report, catalogue: w.get("catalogue.json"), manifest: w.inputs.manifest,
    assets: w.get("assets.json") };
  return { ...w, input, photo };
}

test("the public delivery publishes only the cleared crop and nothing else", async t => {
  const w = await photoFixture();
  t.after(w.close);
  const deliverable = await publicDelivery(w.input, 22);
  assert.deepEqual(deliverable, {
    schema: "gazette-delivery/1", book: "CommunityBook", cutoff: 22, cuts: [
      { article: "Canal", passage: "Lead", from: 1, to: 4, source: "Photo", start: 10, stop: 20 },
    ],
  });
  const serialized = JSON.stringify(deliverable);
  // No report/catalogue digest, excerpt, withheld row, clearance name or the
  // in-house crop's timing may be inferable from the public sheet.
  assert.doesNotMatch(serialized, /internal|NearPublic|clearance|withheld|excerpt|whole-photograph/i);
  assert.equal(Object.hasOwn(deliverable, "withheld"), false);
  assert.equal(Object.hasOwn(deliverable, "authority"), false);
});

test("the internal proof keeps the original and explains the withheld crop", async t => {
  const w = await photoFixture();
  t.after(w.close);
  const delivery = w.get("delivery.json");
  const auditPath = w.get("audit.json");
  const sealed = await issuePublicDelivery(w.input, 22, delivery);
  const proof = await issueInternalAudit(w.input, 22, auditPath);
  assert.equal(proof.audit.delivery, sealed.checksum as string);
  assert.deepEqual(proof.audit.publicCut.map(row => [row.from, row.to]), [[1, 4]]);
  const hidden = proof.audit.withheld.find(row => row.reason === "internal_audience");
  assert.ok(hidden);
  assert.equal(hidden.excerpt, "巷𠀀");
  assert.deepEqual(proof.audit.withheld.filter(row => row.reason !== "internal_audience"), []);
  assert.equal(proof.audit.original[0].medium, "Photo");
  assert.equal(proof.audit.original[0].intact, true);
  assert.deepEqual(proof.audit.replacements, []);
  assert.deepEqual(proof.audit.authority.map(row => [row.id, row.audience]), [["NearPublic", "public"]]);
  assert.equal((await verifyPublicDelivery(w.input, delivery)).verified, true);
  assert.equal((await verifyInternalAudit(w.input, auditPath, delivery)).verified, true);
});

test("a swapped original photograph is caught by the internal proof", async t => {
  const w = await photoFixture();
  t.after(w.close);
  const delivery = w.get("delivery.json");
  await issuePublicDelivery(w.input, 22, delivery);
  await writeFile(w.get("photo.bin"), Buffer.from("swapped-photograph!!"));
  const audit = await internalAudit(w.input, 22);
  assert.deepEqual(audit.replacements.map(row => row.medium), ["Photo"]);
  const photo = audit.original.find(row => row.medium === "Photo");
  assert.equal(photo?.intact, false);
  assert.equal(audit.consistent, false);
  const auditPath = w.get("audit.json");
  await issueInternalAudit(w.input, 22, auditPath);
  await assert.rejects(verifyInternalAudit(w.input, auditPath, delivery), /replaced/);
});

test("a late withdrawal hides the crop going forward but not for the signed period", async t => {
  const w = await photoFixture();
  t.after(w.close);
  const signed = await publicDelivery(w.input, 22);
  assert.equal(signed.cuts.length, 1);
  await w.json("catalogue.json", {
    ...(await jsonInput(w.get("catalogue.json")) as object),
    clearances: [{ id: "NearPublic", medium: "Photo", start: 10, stop: 20, audience: "public",
      granted: 15, withdrawn: 30 }],
  });
  assert.deepEqual((await publicDelivery(w.input, 22)).cuts, signed.cuts);
  assert.deepEqual((await publicDelivery(w.input, 31)).cuts, []);
  const queue = await deliveryQueue(w.input, 31);
  assert.deepEqual(queue.totals, [
    { reason: "clearance_withdrawn", count: 1 }, { reason: "internal_audience", count: 1 },
  ]);
});

test("a clearance for another crop cannot release this citation", async t => {
  const w = await photoFixture([
    { id: "FarPublic", medium: "Photo", start: 40, stop: 50, audience: "public", granted: 15 },
  ]);
  t.after(w.close);
  const deliverable = await publicDelivery(w.input, 22);
  assert.deepEqual(deliverable.cuts, []);
  const queue = await deliveryQueue(w.input, 22);
  assert.equal(queue.totals.find(row => row.reason === "outside_public_clearance")?.count, 1);
  assert.equal(queue.totals.find(row => row.reason === "internal_audience")?.count, 1);
});

test("the in-house crop does not release the public one and overlaps stay per audience", async t => {
  const w = await photoFixture([
    { id: "NearPublic", medium: "Photo", start: 10, stop: 20, audience: "public", granted: 15 },
    { id: "FarInternal", medium: "Photo", start: 40, stop: 50, audience: "internal", granted: 15 },
  ]);
  t.after(w.close);
  // Both citations cover overlapping text (1-4 and 1-3), but for different
  // audiences; both may still resolve within their own permission scope.
  const deliverable = await publicDelivery(w.input, 22);
  assert.equal(deliverable.cuts.length, 1);
  const audit = await internalAudit(w.input, 22);
  assert.deepEqual(audit.withheld.filter(row => row.reason === "internal_audience").map(row => row.excerpt),
    ["巷𠀀"]);
  assert.equal(audit.consistent, true);
});

test("overlapping public clearances naming different crops are rejected at intake", async t => {
  const w = await fixture();
  t.after(w.close);
  await w.json("catalogue.json", {
    ...catalogue,
    clearances: [
      { id: "One", medium: "Primary", start: 0, stop: 10, audience: "public", granted: 1 },
      { id: "Two", medium: "Primary", start: 5, stop: 15, audience: "public", granted: 2 },
    ],
  });
  await assert.rejects(async () => readRules(await jsonInput(w.get("catalogue.json"))),
    /overlapping public/);
});

test("without a clearance table the readable-material behaviour is unchanged", async t => {
  const w = await fixture();
  t.after(w.close);
  const rules = readRules(await jsonInput(w.get("catalogue.json")));
  assert.equal(rules.clearances, undefined);
  const report = w.get("r.json");
  await issue(w.inputs, 22, report);
  const deliverable = await publicDelivery({ report, catalogue: w.get("catalogue.json"),
    manifest: w.inputs.manifest, assets: w.get("assets.json") }, 22);
  assert.equal(deliverable.cuts.length, 1);
});

test("the class of leak the editor must prevent is only in the internal file", async t => {
  const w = await photoFixture();
  t.after(w.close);
  const { readFile } = await import("node:fs/promises");
  const publicPath = w.get("public.json");
  const auditPath = w.get("internal.json");
  await issuePublicDelivery(w.input, 22, publicPath);
  await issueInternalAudit(w.input, 22, auditPath);
  const publicBytes = await readFile(publicPath, "utf8");
  const internalBytes = await readFile(auditPath, "utf8");
  // The internal record names the restricted crop, its clearance and its timing.
  assert.match(internalBytes, /NearPublic/);
  assert.match(internalBytes, /巷𠀀/);
  // The public sheet carries none of that, and no pointer to it.
  assert.doesNotMatch(publicBytes, /NearPublic|internal|excerpt|withheld|clearance|巷𠀀|whole-photograph/i);
  assert.doesNotMatch(publicBytes, /"40"|"50"/);
});
