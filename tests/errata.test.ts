import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { digest, issue, verify } from "../src/archive.js";
import { correctionDesk } from "../src/errata.js";
import { fixture, old } from "./fixture.js";

const notice = { id: "Correction", article: "Canal", revision: 1, passage: "Lead", from: 2, to: 3,
  old: "𠀀", proposed: "河", editor: "Editor", received: 25 };

test("corrected text checks original codepoints and requires independent same-content review", async t => {
  const w = await fixture();
  t.after(w.close);
  const source = w.inputs.manifest;
  const archive = w.get("issued.json");
  const { checksum } = await issue(w.inputs, 22, archive);
  const path = w.get("notices.json");
  const read = (time: number) => correctionDesk(archive, source, path, time);
  const wrongReview = { notice: notice.id, editor: "Verifier", observed: 27, decision: "support", content: "0".repeat(64) };
  const ownReview = { ...wrongReview, editor: "Editor", content: digest(notice) };
  const independent = { ...ownReview, editor: "Verifier", observed: 30 };
  const negative = { ...independent, editor: "Second", observed: 35, decision: "dispute" };
  await w.json("notices.json", { schema: "gazette-errata/1", report: checksum,
    reviewers: ["Editor", "Verifier", "Second"], notices: [notice, notice],
    reviews: [wrongReview, ownReview, independent, negative] });
  const early = await read(24);
  assert.deepEqual(early.findings, []);
  assert.deepEqual(early.unknownReviews, []);
  const midway = await read(28);
  assert.equal(midway.findings[0].reason, "awaiting_review");
  assert.deepEqual(midway.findings[0].verifiedBy, []);
  const positive = await read(30);
  assert.equal(positive.findings[0].reason, "ready_for_edit");
  assert.deepEqual(positive.findings[0].verifiedBy?.map(row => row.editor), ["Verifier"]);
  assert.deepEqual(positive.findings[0].affectedCitations, [{ article: "Canal", passage: "Lead", from: 1, to: 4,
    audience: "public", medium: "Primary", publicFacing: true }]);
  const late = await read(35);
  assert.equal(late.findings[0].reason, "review_disputed");
  assert.equal(late.findings[0].verifiedBy?.length, 2);
  assert.equal((await verify(w.inputs, archive)).verified, true);
});

test("wrong edition and changed original content cannot claim a reviewed correction", async t => {
  const w = await fixture();
  t.after(w.close);
  const archive = w.get("issued.json");
  const { checksum } = await issue(w.inputs, 22, archive);
  const path = w.get("notices.json");
  const read = () => correctionDesk(archive, w.inputs.manifest, path, 45);
  const record = { schema: "gazette-errata/1", report: checksum, reviewers: [], reviews: [] };
  await w.json("notices.json", { ...record, notices: [notice, { ...notice, proposed: "灯" }] });
  assert.equal((await read()).findings[0].reason, "notice_disputed");
  await w.json("notices.json", { ...record, notices: [
    { ...notice, id: "Edition", revision: 2 }, { ...notice, id: "Text", old: "桥" }, notice,
  ] });
  assert.deepEqual((await read()).findings.map(row => [row.id, row.reason]), [
    ["Correction", "awaiting_review"], ["Edition", "edition_mismatch"], ["Text", "text_mismatch"],
  ]);
  await writeFile(w.get("old.xml"), old.replace("望", "向"));
  await assert.rejects(read, /source changed/);
  await w.json("notices.json", { ...record, report: "a".repeat(64), notices: [notice] });
  await assert.rejects(read, /another report/);
});

test("a cross-line correction names every affected audience, and late permission changes are surfaced", async t => {
  const w = await fixture();
  t.after(w.close);
  const cite = '<cite passage="Lead" from="1" to="4" media="Primary" alternate="Spare" start="15" stop="25" audience="public"/>'
    + '<cite passage="Lead" from="1" to="3" media="Primary" start="40" stop="50" audience="internal"/>';
  await writeFile(w.get("old.xml"), old.replace(/<cite[^>]*\/>/, cite));
  const archive = w.get("issued.json");
  const { checksum } = await issue(w.inputs, 22, archive);
  const path = w.get("notices.json");
  const crossLine = { id: "Cross", article: "Canal", revision: 1, passage: "Lead", from: 1, to: 3,
    old: "巷𠀀", proposed: "巷河", editor: "Editor", received: 25 };
  await w.json("notices.json", { schema: "gazette-errata/1", report: checksum,
    reviewers: ["Editor", "Verifier"], notices: [crossLine],
    reviews: [{ notice: "Cross", editor: "Verifier", observed: 27, decision: "support",
      content: digest(crossLine) }],
    permissions: [
      { id: "Withdraw", clearance: "NearPublic", action: "withdraw", effective: 30, received: 40 },
      { id: "Future", clearance: "NearPublic", action: "grant", effective: 60, received: 70 },
    ] });
  const verdict = await correctionDesk(archive, w.inputs.manifest, path, 45);
  const cross = verdict.findings.find(row => row.id === "Cross");
  assert.ok(cross && cross.affectedCitations);
  assert.deepEqual(cross.affectedCitations.map(row => [row.from, row.to, row.audience]),
    [[1, 4, "public"], [1, 3, "internal"]]);
  assert.deepEqual(cross.affectedCitations.map(row => row.publicFacing), [true, false]);
  // A withdrawal that arrives after the fact is visible without being applied
  // to the signed edition.
  assert.deepEqual(verdict.permissions.map(row => [row.id, row.action, row.effective]),
    [["Withdraw", "withdraw", 30]]);
  const beforeReceipt = await correctionDesk(archive, w.inputs.manifest, path, 35);
  assert.deepEqual(beforeReceipt.permissions, []);
});
