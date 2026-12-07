const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const read = file => readFileSync(join(__dirname, "..", "deploy", ...file.split("/")), "utf8");
const strip = source => source.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");

test("authenticated save requests include an access token and fail without one", async () => {
  const calls = [];
  let token = "access-token";
  const context = vm.createContext({
    SAVE_API_BASE_URL: "https://api.example.test/prod/",
    ensureToken: async () => token,
    fetch: async (...args) => { calls.push(args); return { ok: true }; }
  });
  vm.runInContext(strip(read("common/save/api.js")), context);
  await context.saveApiRequest("/append", { type: "seed", line: "row" });
  assert.equal(calls[0][0], "https://api.example.test/prod/append");
  assert.equal(calls[0][1].headers.Authorization, "Bearer access-token");
  token = null;
  await assert.rejects(context.saveApiRequest("/append", {}), /ログイン/);
  assert.equal(calls.length, 1);
});

test("fertilizer and pesticide log indexes never overwrite the material masters", async () => {
  for (const type of ["fertilizer", "pesticide"]) {
    const writes = [];
    const context = vm.createContext({
      localStorage: { getItem: () => null },
      loadJSON: async path => path.includes("log-index") ? {} : [{ id: "master" }],
      saveLog: async payload => writes.push(payload),
      console
    });
    vm.runInContext(strip(read("common/general-log/base.js")), context);
    await context.updateIndex(type, ["field"], "2026", "record.json");
    const file = writes[0].files[0];
    assert.equal(file.path, `data/log-index/${type}.json`);
    assert.deepEqual(JSON.parse(file.content), { field: { 2026: ["record.json"] } });
  }
});

test("legacy log-index objects are retained when moving to the separate index", async () => {
  const writes = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null },
    loadJSON: async path => path === "/data/fertilizer-index.json"
      ? { oldField: { 2025: ["old.json"] } }
      : path === "/data/fertilizer/fertilizer-index.json" ? [{ id: "master" }] : {},
    saveLog: async payload => writes.push(payload),
    console
  });
  vm.runInContext(strip(read("common/general-log/base.js")), context);
  await context.updateIndex("fertilizer", ["newField"], "2026", "new.json");
  assert.deepEqual(JSON.parse(writes[0].files[0].content), {
    oldField: { 2025: ["old.json"] },
    newField: { 2026: ["new.json"] }
  });
});
