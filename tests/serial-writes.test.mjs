import { test } from "node:test";
import assert from "node:assert/strict";
import { createSerialWrites } from "../src/lib/serial-writes.mjs";

test("slow earlier write cannot finish after the newest save for the same file", async () => {
  const enqueue = createSerialWrites();
  let finish;
  const waiting = new Promise((resolve) => { finish = resolve; });
  const written = [];
  const oldSave = enqueue("file", async () => { await waiting; written.push("old"); });
  const newSave = enqueue("file", async () => { written.push("new"); });
  await enqueue("other", async () => { written.push("other"); });
  assert.deepEqual(written, ["other"]);
  finish();
  await Promise.all([oldSave, newSave]);
  assert.deepEqual(written, ["other", "old", "new"]);
});

test("a failed write keeps its rejection and permits a later retry", async () => {
  const enqueue = createSerialWrites();
  const failedSave = enqueue("file", async () => { throw new Error("mocked I/O failure"); });
  const retry = enqueue("file", async () => {});
  await assert.rejects(failedSave, /mocked I\/O failure/);
  await retry;
});
