const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = path => readFileSync(join(__dirname, "..", "deploy", ...path), "utf8")
  .replace(/^import .*;\s*$/gm, "").replace(/^export /gm, "");

test("weight API surfaces conflicts and validates snapshot responses", async () => {
  const context = vm.createContext({
    saveApiRequest: async () => ({ ok: false, status: 409, json: async () => ({ error: "別の更新があります" }) })
  });
  vm.runInContext(source(["common", "save", "weight.js"]), context);
  await assert.rejects(context.replaceWeightSnapshot("csv", '"old"'), /別の更新/);
  context.saveApiRequest = async () => ({ ok: true, json: async () => ({ content: "csv" }) });
  await assert.rejects(context.readWeightSnapshot(), /不正/);
});

test("CSV backup restore uses the observed revision and does not fall back on conflict", async () => {
  const messages = [];
  let replacement;
  let unconditional = 0;
  const context = vm.createContext({
    window: {}, console: { error() {} },
    prompt: () => "backup.csv", confirm: () => true,
    alert: value => messages.push(value), showSaveModal() {}, updateSaveModal() {},
    completeSaveModal: value => messages.push(value), enqueueSummaryUpdate() {},
    readWeightSnapshot: async () => ({ revision: '"before"' }),
    replaceWeightSnapshot: async (csv, revision) => {
      replacement = { csv, revision };
      throw new Error("別の更新があります");
    },
    saveLog: async () => { unconditional++; },
    fetch: async () => ({ ok: true, text: async () => "backup-data" }),
    parseCsvText: () => [{ shippingDate: "2026-01-01" }],
    parseStrictCsv: () => ({ rows: [{ shippingDate: "2026-01-01" }] })
  });
  vm.runInContext(source(["admin", "edit-csv", "saver.js"]), context);
  await context.restoreCsvFromBackup("weight", "all.csv");
  assert.equal(replacement.revision, '"before"');
  assert.equal(replacement.csv, "backup-data");
  assert.equal(unconditional, 0);
  assert.ok(messages.some(message => /別の更新/.test(message)));
});
