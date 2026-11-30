const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "common", "summary.js"), "utf8")
  .replace(/^import[\s\S]*?;\r?\n/gm, "")
  .replace(/^export /gm, "");

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function harness({ saveLog, saveJSON, planting = [{ plantingRef: "lot", field: "field", plantDate: "2026-08-18" }] }) {
  const events = [];
  const completions = [];
  const listeners = new Map();
  const rows = { planting, harvest: [], weight: [], "discard-planting": [] };
  const window = {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    dispatchEvent(event) {
      events.push(event);
      for (const fn of listeners.get(event.type) || []) fn(event);
    }
  };
  const context = vm.createContext({
    window,
    console: { log() {}, error() {}, warn() {} },
    fetch: async url => {
      const type = url.match(/logs\/([^/]+)\/all\.csv/)[1];
      return { ok: true, text: async () => JSON.stringify(rows[type]) };
    },
    Papa: { parse: text => ({ data: JSON.parse(text) }) },
    safeFieldName: value => value,
    safeFileName: value => value,
    loadJSON: async () => ({}),
    saveLog,
    saveJSON,
    nowJstIso: () => "2026-11-30T00:00:00+09:00",
    showSaveModal() {},
    updateSaveModal() {},
    completeSaveModal: message => completions.push(message),
    setTimeout: fn => setImmediate(fn),
    CustomEvent: class {
      constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
    }
  });
  vm.runInContext(source, context);
  return { window, events, completions };
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error("Timed out waiting for summary update");
}

test("completion waits for summary and index writes, including items queued during a write", async () => {
  const firstWrite = deferred();
  const indexWrite = deferred();
  let writes = 0;
  let indexes = 0;
  const h = harness({
    planting: [
      { plantingRef: "lot", field: "field", plantDate: "2026-08-18" },
      { plantingRef: "lot2", field: "field", plantDate: "2026-08-18" }
    ],
    saveLog: () => ++writes === 1 ? firstWrite.promise : Promise.resolve(),
    saveJSON: () => ++indexes === 1 ? indexWrite.promise : Promise.resolve()
  });
  h.window.enqueueSummaryUpdate("lot");
  await until(() => writes === 1);
  h.window.enqueueSummaryUpdate("lot2");
  assert.equal(h.completions.length, 0);
  assert.equal(h.events.filter(e => e.type === "summaryQueueEmpty").length, 0);
  firstWrite.resolve();
  await until(() => indexes === 1);
  assert.equal(h.completions.length, 0);
  indexWrite.resolve();
  await until(() => h.completions.length === 1);
  assert.equal(writes, 2);
  assert.equal(indexes, 2);
  assert.equal(h.events.find(e => e.type === "summaryQueueEmpty").detail.success, true);
});

test("write errors are reported rather than shown as successful saves", async () => {
  const h = harness({
    saveLog: async () => { throw new Error("upload failed"); },
    saveJSON: async () => {}
  });
  h.window.enqueueSummaryUpdate("lot");
  await until(() => h.completions.length === 1);
  assert.match(h.completions[0], /サマリー更新に失敗.*upload failed/);
  assert.equal(h.events.find(e => e.type === "summaryQueueEmpty").detail.success, false);
});

test("missing planting records are reported as summary failures", async () => {
  const h = harness({ planting: [], saveLog: async () => {}, saveJSON: async () => {} });
  h.window.enqueueSummaryUpdate("missing");
  await until(() => h.completions.length === 1);
  assert.match(h.completions[0], /定植記録が見つかりません/);
  assert.equal(h.events.find(e => e.type === "summaryQueueEmpty").detail.success, false);
});
