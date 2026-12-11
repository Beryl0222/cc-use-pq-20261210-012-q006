import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { issue, trace, verify } from "../src/archive.js";
import { auditBundle } from "../src/bundle.js";
import { desk } from "../src/copydesk.js";
import { checkPages } from "../src/page-proof.js";
import { sha } from "../src/receipts.js";

const photo = '<article id="Photo" revision="1" received="10" publisher="Archive">'
  + '<passage id="Note" lang="zh">旧照说明文字记录</passage>'
  + '<cite passage="Note" from="1" to="3" media="Print" start="10" stop="20"/>'
  + '<cite passage="Note" from="3" to="5" media="Print" start="40" stop="60"/>'
  + '</article>';
const bridge = '<article id="Bridge" revision="1" received="10" publisher="Archive">'
  + '<passage id="Body" lang="zh">桥体记录</passage>'
  + '<cite passage="Body" from="0" to="2" media="Internal" alternate="Public" start="50" stop="60"/>'
  + '</article>';
const catalogue = {
  book: "CommunityBook",
  ownership: [{ article: "Photo", publisher: "Archive" }, { article: "Bridge", publisher: "Archive" }],
  media: [
    { id: "Internal", languages: ["zh"], duration: 100, received: 5,
      available: [{ start: 0, stop: 100 }], cleared: [{ start: 0, stop: 10 }] },
    { id: "Print", languages: ["zh"], duration: 100, received: 5,
      available: [{ start: 0, stop: 100 }], cleared: [{ start: 5, stop: 25 }] },
    { id: "Public", languages: ["zh"], duration: 100, received: 5,
      available: [{ start: 0, stop: 100 }], cleared: [{ start: 0, stop: 100 }] },
  ],
};

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "gazette-clearance-"));
  const get = (name: string) => join(path, name);
  const json = (name: string, value: unknown) => writeFile(get(name), JSON.stringify(value));
  await Promise.all([
    writeFile(get("photo.xml"), photo),
    writeFile(get("bridge.xml"), bridge),
    json("catalogue.json", catalogue),
    json("sources.json", { sources: [{ id: "PhotoCopy", file: "photo.xml" }, { id: "BridgeCopy", file: "bridge.xml" }] }),
  ]);
  return { get, json, inputs: { manifest: get("sources.json"), catalogue: get("catalogue.json"), width: 4096 },
    close: () => rm(path, { recursive: true, force: true }) };
}

test("only the licensed crop of one photograph reaches the public delivery", async t => {
  const w = await fixture();
  t.after(w.close);
  const issued = w.get("issued.json");
  const envelope = await issue(w.inputs, 20, issued);
  const work = await desk(issued);
  assert.equal(work.placements.length, 2);
  assert.deepEqual(work.placements.map(row => [row.article, row.medium]), [
    ["Bridge", "Public"], ["Photo", "Print"],
  ]);
  assert.equal(work.restricted.length, 1);
  const held = work.restricted[0];
  assert.deepEqual([held.article, held.medium, held.start, held.stop], ["Photo", "Print", 40, 60]);
  assert.deepEqual(held.gaps, [{ start: 40, stop: 60 }]);
  assert.equal(held.excerpt, "明文");
  assert.deepEqual(work.pending, []);

  const printAsset = Buffer.from("licensed-print-run");
  const publicAsset = Buffer.from("open-shelf-copy");
  await Promise.all([writeFile(w.get("print.bin"), printAsset), writeFile(w.get("public.bin"), publicAsset)]);
  await w.json("assets.json", { assets: [
    { id: "Print", file: "print.bin", length: printAsset.length, hash: sha(printAsset) },
    { id: "Public", file: "public.bin", length: publicAsset.length, hash: sha(publicAsset) },
  ] });
  const delivery = await auditBundle(issued, w.get("assets.json"), 1024);
  assert.deepEqual(delivery.deferred, []);
  assert.equal(delivery.available.length, 2);
  assert.deepEqual(delivery.available[0].placements, [{ article: "Photo", passage: "Note", from: 1, to: 3 }]);
  assert.deepEqual(delivery.available[1].placements, [{ article: "Bridge", passage: "Body", from: 0, to: 2 }]);

  const proof = (from: number, to: number, panel: string) => ({ article: "Photo", revision: 1,
    passage: "Note", from, to, page: 7, panel, medium: "Print", checkedAt: 21 });
  await w.json("proofs.json", { schema: "gazette-pages/1", book: catalogue.book,
    report: envelope.checksum, proofs: [proof(1, 3, "Front"), proof(3, 5, "Back")] });
  const pages = await checkPages(issued, w.get("proofs.json"), 21);
  assert.deepEqual(pages.audit.map(row => row.code), ["unknown_citation", "verified"]);
  assert.deepEqual(pages.missing.map(row => row.article), ["Bridge"]);
  assert.equal(pages.pages[0].panels.length, 1);
});

test("a withdrawal that arrives late pulls even cleared crops out of the delivery", async t => {
  const w = await fixture();
  t.after(w.close);
  const early = w.get("early.json");
  await issue(w.inputs, 20, early);
  assert.equal((await desk(early)).placements.length, 2);
  await w.json("catalogue.json", { ...catalogue, media: catalogue.media.map(row =>
    row.id === "Print" ? { ...row, withdrawn: 30 } : row) });
  const late = w.get("late.json");
  await issue(w.inputs, 40, late);
  const work = await desk(late);
  assert.deepEqual(work.placements.map(row => row.article), ["Bridge"]);
  assert.deepEqual(work.restricted, []);
  assert.equal(work.pending.length, 2);
  assert.deepEqual(work.pending[0].attempted, [{ id: "Print", status: "withdrawn" }]);
  assert.deepEqual(work.totals, [{ reason: "unresolved", count: 2, articles: ["Photo"] }]);
});

test("internal review still sees restricted crops against the original and detects a replaced original", async t => {
  const w = await fixture();
  t.after(w.close);
  const issued = w.get("issued.json");
  await issue(w.inputs, 20, issued);
  const evidence = await trace(issued, w.inputs.manifest, "Photo");
  assert.equal(evidence.original, photo);
  assert.equal(evidence.excerpts.length, 2);
  assert.equal((await verify(w.inputs, issued)).verified, true);
  await writeFile(w.get("photo.xml"), photo.replace("旧照", "新照"));
  await assert.rejects(verify(w.inputs, issued), /changed/);
  await assert.rejects(trace(issued, w.inputs.manifest, "Photo"), /changed/);
});

test("catalogues without clearance windows keep every viewable citation public", async t => {
  const w = await fixture();
  t.after(w.close);
  await w.json("catalogue.json", { ...catalogue,
    media: catalogue.media.map(({ id, languages, duration, received, available }) =>
      ({ id, languages, duration, received, available })) });
  const issued = w.get("issued.json");
  await issue(w.inputs, 20, issued);
  const work = await desk(issued);
  assert.deepEqual(work.restricted, []);
  assert.deepEqual(work.pending, []);
  assert.equal(work.placements.length, 3);
  assert.deepEqual(work.placements.map(row => [row.article, row.medium]), [
    ["Bridge", "Internal"], ["Photo", "Print"], ["Photo", "Print"],
  ]);
});
