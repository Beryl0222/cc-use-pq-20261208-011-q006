import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import { Ledger } from "../src/ledger/receive.js";
import { readRegistry } from "../src/register/registry.js";
import { chunks, csv, fields, newLedger, TIMES } from "./support.js";

function code(expected: string) {
  return (error: unknown) => error instanceof RequestError && error.code === expected;
}

const journalPath = (root: string) => join(root, "requests", "journal.ndjson");

async function reopened(_t: TestContext, root: string) {
  const ledger = new Ledger(await readRegistry("fixtures/registry.json"), root);
  await ledger.initialize();
  return ledger;
}

test("只有符合范围且有授权的来件才能结清定向补证", async t => {
  const { ledger, root } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "observe", ticket: "T17",
  });
  assert.equal(request.status, "open");
  assert.equal(request.received.length, 0);

  // Another shift reusing the ticket number, rejected authority, and a source
  // outside the shift: all stay queryable, none settles the request.
  await ledger.ingest("field", chunks(csv([fields(1, {
    shift: "night", ticket: "T17", id: "NIGHT-OBSERVE", at: "2026-11-30T16:02:00.000Z",
  })])));
  await ledger.ingest("desk", chunks(csv([
    fields(1, { id: "DENIED-ROLE", role: "inspector" }),
    fields(1, { id: "DENIED-ACTOR", actor: "ren" }),
  ])));
  await ledger.ingest("annex", chunks(csv([fields(0, { shift: "annex", ticket: "TX", id: "ANNEX" })])));
  const open = await ledger.requests.view(request.id);
  assert.equal(open.status, "open");
  assert.equal(open.response, null);
  assert.deepEqual(open.received, []);

  const arrival = await ledger.ingest("field", chunks(csv([fields(1, { id: "DAY-OBSERVE" })])));
  assert.equal(arrival.manifest.status, "indexed");
  assert.equal(arrival.closures!.length, 1);
  assert.equal(arrival.closures![0]!.request, request.id);
  assert.equal(arrival.closures![0]!.evidenceId, "DAY-OBSERVE");
  const settled = await ledger.requests.view(request.id);
  assert.equal(settled.status, "closed");
  assert.equal(settled.response!.evidence.id, "DAY-OBSERVE");
  assert.equal(settled.conflicts.length, 0);
  const ref = settled.response!.originals[0]!;
  const original = await ledger.documents.original(ref, ref.index, ref.span);
  assert.match(original.bytes.toString("utf8"), /^DAY-OBSERVE,/);

  // Reception state and request settlement are reported separately.
  assert.equal(arrival.replay, false);
  const restarted = await reopened(t, root);
  assert.deepEqual(await restarted.requests.view(request.id), settled);
});

test("相邻数据块里的两份补件只结清一次，冲突双方都留原件", async t => {
  const { ledger } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "align", ticket: "T17",
  });
  const earlier = fields(2, { id: "Z-ALIGN", note: "现场补件", at: TIMES[2] });
  const later = fields(2, { id: "M-ALIGN", note: "另一份补件", at: TIMES[2] });
  const body = csv([earlier, later]);

  // Split the two records across a chunk boundary inside the second record.
  const cut = Buffer.byteLength(csv([earlier])) + 12;
  const arrival = await ledger.ingest("copies", chunks(body, [cut]));
  assert.equal(arrival.manifest.status, "indexed");
  assert.equal(arrival.closures!.length, 1);
  const view = await ledger.requests.view(request.id);
  assert.equal(view.status, "closed");
  assert.equal(view.received.length, 2);
  // Same observation time: the tie breaks on evidence id, not arrival order.
  assert.equal(view.response!.evidence.id, "M-ALIGN");
  assert.deepEqual(view.conflicts.map(version => version.evidence.id), ["Z-ALIGN"]);
  for (const version of [view.response!, ...view.conflicts]) {
    const ref = version.originals[0]!;
    const raw = await ledger.documents.original(ref, ref.index, ref.span);
    assert.match(raw.bytes.toString("utf8"), new RegExp(`^${version.evidence.id},`));
  }
});

test("同编号材料分属不同班次时只在申请范围内结清", async t => {
  const { ledger } = await newLedger(t);
  const day = await ledger.requests.create({ shift: "day", component: "A17", stage: "lift", ticket: "T17" });
  const night = await ledger.requests.create({ shift: "night", component: "A17", stage: "lift", ticket: "T17" });
  const arrival = await ledger.ingest("field", chunks(csv([
    fields(0, { id: "DAY-LIFT" }),
    fields(0, { id: "NIGHT-LIFT", shift: "night", at: "2026-11-30T16:01:00.000Z" }),
  ])));
  assert.deepEqual(arrival.closures!.map(closure => closure.request).sort(),
    [day.id, night.id].sort());
  assert.equal((await ledger.requests.view(day.id)).response!.evidence.id, "DAY-LIFT");
  assert.equal((await ledger.requests.view(night.id)).response!.evidence.id, "NIGHT-LIFT");
});

test("补件与申请先后到达结果一致", async t => {
  const first = await newLedger(t);
  const second = await newLedger(t);
  const question = { shift: "day", component: "A17", stage: "align", ticket: "T17" };
  const one = csv([fields(2, { id: "A-ALIGN", at: TIMES[2] })]);
  const two = csv([fields(2, { id: "B-ALIGN", at: TIMES[2] })]);

  const late = await first.ledger.requests.create(question);
  await first.ledger.ingest("copies", chunks(one));
  await first.ledger.ingest("desk", chunks(two));

  await second.ledger.ingest("desk", chunks(two));
  await second.ledger.ingest("copies", chunks(one));
  const early = await second.ledger.requests.create(question);

  assert.deepEqual(await first.ledger.requests.view(late.id), await second.ledger.requests.view(early.id));
  const settled = await second.ledger.requests.view(early.id);
  assert.equal(settled.status, "closed");
  assert.equal(settled.response!.evidence.id, "A-ALIGN");
  assert.deepEqual(settled.conflicts.map(version => version.evidence.id), ["B-ALIGN"]);
});

test("进程重开后申请可查，截断与旧分段重放不改变已结束申请", async t => {
  const { ledger, root } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "weld", ticket: "T17",
  });
  await ledger.ingest("desk", chunks(csv([fields(3, { id: "W-CLOSE" })])));
  const closed = await ledger.requests.view(request.id);
  assert.equal(closed.status, "closed");

  // A crash leaves an unterminated trailing segment; it was never acknowledged.
  await appendFile(journalPath(root), '{"kind":"withdrawn","request":');
  const restarted = await reopened(t, root);
  assert.deepEqual(await restarted.requests.view(request.id), closed);
  assert.equal((await readFile(journalPath(root), "utf8")).endsWith("\n"), true);

  // Replaying older, already-finished segments must not move the request again.
  const lines = (await readFile(journalPath(root), "utf8")).trimEnd().split("\n");
  await appendFile(journalPath(root), lines.slice(0, 2).join("\n") + "\n");
  const replayed = await reopened(t, root);
  assert.deepEqual(await replayed.requests.view(request.id), closed);

  const other = await replayed.requests.create({
    shift: "day", component: "B28", stage: "lift", ticket: "T28",
  });
  await replayed.ingest("field", chunks(csv([fields(0, { ticket: "T28", id: "B-LIFT" })])));
  assert.equal((await replayed.requests.view(other.id)).status, "closed");
});

test("撤回后旧申请不再因来件改变状态，且不能结清后再撤", async t => {
  const { ledger } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "observe", ticket: "T17",
  });
  const withdrawn = await ledger.requests.withdraw(request.id);
  assert.equal(withdrawn.status, "withdrawn");
  assert.deepEqual(await ledger.requests.withdraw(request.id), withdrawn);
  await ledger.ingest("field", chunks(csv([fields(1, { id: "LATE" })])));
  assert.deepEqual(await ledger.requests.view(request.id), withdrawn);
  const closed = await ledger.requests.create({
    shift: "day", component: "A17", stage: "align", ticket: "T17",
  });
  await ledger.ingest("desk", chunks(csv([fields(2, { id: "CLOSE-IT" })])));
  await assert.rejects(ledger.requests.withdraw(closed.id), code("request_closed"));
});

test("申请范围在写入前校验，编号不可复用", async t => {
  const { ledger } = await newLedger(t);
  await assert.rejects(ledger.requests.create({ shift: "day", component: "Z99", stage: "lift" }),
    code("request_component"));
  await assert.rejects(ledger.requests.create({ shift: "missing", component: "A17", stage: "lift" }),
    code("shift_missing"));
  await assert.rejects(ledger.requests.create({ shift: "day", component: "A17", stage: "lift",
    ticket: "T28" }), code("request_ticket"));
  await assert.rejects(ledger.requests.create({ shift: "day", component: "A17", stage: "lift",
    extra: true }), code("request_fields"));
  const request = await ledger.requests.create({ id: "SUP-1", shift: "day", component: "A17",
    stage: "observe", ticket: "T17", note: "缺观察单" });
  assert.equal(request.id, "SUP-1");
  await assert.rejects(ledger.requests.create({ id: "SUP-1", shift: "day", component: "A17",
    stage: "observe" }), code("request_exists"));
  assert.deepEqual((await ledger.requests.list("day")).map(view => view.id), ["SUP-1"]);
  assert.deepEqual(await ledger.requests.list("night"), []);
  await assert.rejects(ledger.requests.view("unknown"), code("request_missing"));
});

test("隔离上传的部分行只供追查，不结清申请", async t => {
  const { ledger } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "observe", ticket: "T17",
  });
  const good = csv([fields(1, { id: "EARLY-ROW" })]);
  const body = Buffer.concat([good, Buffer.from('BROKEN,"未结束\r\n')]);
  const result = await ledger.ingest("field", chunks(body));
  assert.equal(result.manifest.status, "quarantined");
  assert.equal(result.closures?.length ?? 0, 0);
  assert.equal((await ledger.requests.view(request.id)).status, "open");
});

test("并发补件只记录一次结清", async t => {
  const { ledger } = await newLedger(t);
  const request = await ledger.requests.create({
    shift: "day", component: "A17", stage: "align", ticket: "T17",
  });
  const one = csv([fields(2, { id: "A-ALIGN", at: TIMES[2] })]);
  const two = csv([fields(2, { id: "B-ALIGN", at: TIMES[2] })]);
  const [left, right] = await Promise.all([
    ledger.ingest("desk", chunks(one, [7, 40])),
    ledger.ingest("copies", chunks(two, [3, 24, 50])),
  ]);
  assert.equal((left.closures?.length ?? 0) + (right.closures?.length ?? 0), 1);
  const view = await ledger.requests.view(request.id);
  assert.equal(view.status, "closed");
  assert.equal(view.received.length, 2);
});
