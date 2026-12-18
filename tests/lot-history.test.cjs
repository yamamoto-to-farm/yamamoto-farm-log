const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "fields", "lot-history.js"), "utf8")
  .replace(/^import .*;\s*$/gm, "").replace(/^export /gm, "");
const context = vm.createContext({ todayLocalYmd: () => "2026-12-18" });
vm.runInContext(source, context);

test("timeline includes only matching seed and planting identifiers", () => {
  const data = context.buildLotHistory("lot",
    [{ plantingRef: "lot", seedRef: "seed-1", plantDate: "2026-08-01", field: "A", variety: "V", quantity: "10" }],
    [{ seedRef: "seed-1", seedDate: "2026-07-01", varietyName: "V", trayCount: "1" },
      { seedRef: "other", seedDate: "2026-07-02" }],
    [{ seedRef: "seed-1", discard: "2" }],
    [{ date: "2026-07-15", targets: '[{"seedRef":"seed-1"}]' },
      { date: "2026-07-16", targets: '[{"seedRef":"other"}]' }],
    [{ plantingRef: "lot", harvestDate: "2026-11-01", shippingDate: "2026-11-02", amount: "3" }],
    [{ plantingRef: "lot", shippingDate: "2026-11-03", bins: "3", totalWeight: "500" },
      { plantingRef: "other", shippingDate: "2026-11-03", bins: "1", totalWeight: "100" }]);
  assert.deepEqual(Array.from(data.events, event => event.label),
    ["播種", "育苗防除", "定植", "収穫", "出荷・計量", "育苗記録（日付なし）"]);
  assert.equal(data.start, "2026-07-01");
  assert.equal(data.end, "2026-11-01");
});

test("invalid nursery target JSON is not reported as no record", () => {
  assert.throws(() => context.buildLotHistory("lot",
    [{ plantingRef: "lot", seedRef: "seed-1", plantDate: "2026-08-01" }],
    [], [], [{ targets: "bad" }], [], []), /不正/);
});

test("timeline keeps directly linked events visible when reference logs cannot be read", async () => {
  const host = { innerHTML: "", textContent: "" };
  context.document = { getElementById: () => host };
  context.location = { search: "?ref=lot" };
  context.URLSearchParams = URLSearchParams;
  context.console = { error() {} };
  context.loadStrictCsv = async path => ({ rows: path.includes("/planting/")
    ? [{ plantingRef: "lot", seedRef: "seed-1", plantDate: "2026-08-01", field: "A", variety: "V" }]
    : path.includes("/seed/") ? [{ seedRef: "seed-1", seedDate: "2026-07-01" }] : [] });
  context.getFieldWorkRows = async () => { throw new Error("HTTP 403"); };
  await context.initLotHistory();
  assert.match(host.innerHTML, /直接対応する履歴/);
  assert.match(host.innerHTML, /参考作業を取得できません：HTTP 403/);
  assert.doesNotMatch(host.innerHTML, /参考記録はありません/);
});
