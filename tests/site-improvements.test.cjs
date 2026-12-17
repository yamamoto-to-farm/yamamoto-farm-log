const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

function moduleSource(path) {
  return readFileSync(join(__dirname, "..", "deploy", path), "utf8")
    .replace(/^import[\s\S]*?;\r?\n/gm, "")
    .replace(/^export /gm, "");
}

test("field logs tolerate missing files but report other failures without partial results", async () => {
  const errors = [];
  const values = {
    a: { years: { 2026: { entries: [] } } },
    b: Object.assign(new Error("not found"), { status: 404 }),
    c: Object.assign(new Error("forbidden"), { status: 403 }),
    d: new SyntaxError("invalid JSON"),
  };
  const context = vm.createContext({
    console: { error: (...args) => errors.push(args) },
    loadJSON: async path => {
      const value = values[path.match(/\/([^/]+)\.json$/)[1]];
      if (value instanceof Error) throw value;
      return value;
    },
  });
  vm.runInContext(moduleSource("common\\field-log-loader.js"), context);
  const load = context.loadFieldLogFiles;
  const fields = ["a", "b", "c", "d"].map(safe => ({ original: `field-${safe}`, safe }));
  const ok = await load("weeding", fields.slice(0, 2));
  assert.equal(ok.length, 1);
  assert.equal(ok[0].field.original, "field-a");
  await assert.rejects(load("weeding", fields), /field-c.*field-d.*再読み込み/);
  assert.equal(errors.length, 1);
});

test("summary display distinguishes absent, ambiguous zero and positive weight, and links seed IDs", () => {
  const context = vm.createContext({});
  vm.runInContext(moduleSource("common\\seed-remaining.js"), context);
  vm.runInContext(moduleSource("common\\summary-display.js"), context);
  assert.equal(context.hasShippingWeight({ count: 0, totalWeight: 0 }), false);
  assert.equal(context.hasShippingWeight({ count: 1, totalWeight: 0 }), false);
  assert.match(context.shippingWeightText({ count: 1, totalWeight: 0 }), /0.0 kg.*未入力/);
  assert.equal(context.shippingWeightText({ count: 0, totalWeight: 0 }), "記録なし");
  assert.equal(context.shippingWeightText({ count: 1, totalWeight: 12 }), "12.0 kg");
  assert.match(context.shippingWeightText({ count: 1, totalWeight: "0.0" }), /未入力/);
  assert.equal(context.shippingWeightText({ totalWeight: 0 }), "確認できません");
  assert.equal(context.hasShippingWeight({ count: 1, totalWeight: null }), false);
  assert.equal(context.hasShippingWeight({ count: 1, totalWeight: "bad" }), false);
  assert.equal(context.seedRecordLinks(""), "播種ID未登録");
  const links = context.seedRecordLinks("A&B／C,D");
  assert.match(links, /seedRef=A%26B/);
  assert.match(links, /A&amp;B/);
  assert.match(links, /seedRef=C/);
  assert.match(links, /seedRef=D/);
});

test("seed reference opens matching rows regardless of the current season and reports missing IDs", async () => {
  const status = {
    hidden: true,
    append(_space, link) { this.link = link; },
  };
  const location = { pathname: "/list/list.html", search: "?mode=seed&seedRef=A%2FB" };
  const context = vm.createContext({
    URLSearchParams,
    location,
    history: { replaceState(_a, _b, url) { location.search = url.slice(url.indexOf("?")); } },
    window: { currentFilterState: { year: "other" } },
    document: {
      getElementById: () => status,
      createElement: () => ({}),
    },
    splitSeedRefs: value => String(value || "").split(/[\/／,]/).map(ref => ref.trim()).filter(Boolean),
    console,
  });
  vm.runInContext(moduleSource("list\\seedList.js"), context);
  context.applyDefaultSeasonFilterIfNeeded({ 2026: ["12"] });
  vm.runInContext(`
    initialized = true;
    seedRows = [{ seedRef: "A" }, { seedRef: "C" }];
    renderTable = rows => { globalThis.rendered = rows; };
    applyAllFilters = () => [];
  `, context);
  await context.renderSeedList();
  assert.equal(context.rendered.length, 1);
  assert.equal(context.rendered[0].seedRef, "A");
  assert.match(status.textContent, /見つかりません：B/);
  assert.equal(status.link.href, "/list/list.html?mode=seed");
  context.clearSeedRefSelection();
  assert.equal(status.hidden, true);
  assert.equal(location.search, "?mode=seed");
});

test("analysis cards use weighed bins and expose partial, invalid and unavailable records", async () => {
  const context = vm.createContext({
    splitSeedRefs: value => String(value || "").split(/[\/／,]/).filter(Boolean),
    calcAreaM2: () => 1000, calcAreaTan: () => 1,
    calcYieldPerTan: weight => weight.toFixed(1), calcUnitsPerTan: units => units,
    calcAvgWeight: (weight, units) => (weight / units).toFixed(2), calcDaysToHarvest: () => 60,
    getSeedlingSummary: () => ({}), loadNotesForPlantingRef: async () => [],
  });
  vm.runInContext(moduleSource("common\\summary-display.js"), context);
  vm.runInContext(moduleSource("common\\weighing-summary.js"), context);
  vm.runInContext(moduleSource("analysis\\card-summary.js"), context);
  const summary = {
    plantingRef: "p", lastUpdated: "2026-12-01",
    planting: { seedRef: "A", plantDate: "2026-08-01", quantity: 14, spacing: {}, harvestPlanYM: "2026-12" },
    harvest: { count: 1, totalAmount: 14, firstDate: "2026-12-01", lastDate: "2026-12-01" },
    shipping: { count: 0, totalWeight: 0 },
  };
  const base = { monthly: { "12": { yieldPerTan: 100 } } };
  const harvested = [{ plantingRef: "p", amount: "14" }];
  const build = weights => context.buildWeighingSummaries(harvested, weights);
  let html = await context.renderSummaryCard(summary, base, build([]));
  assert.match(html, /出荷重量：記録なし/);
  assert.match(html, /未計量：14 基/);
  assert.match(html, /反当たり収量（計量済み分）：—/);
  assert.match(html, /seedRef=A/);

  const partial = [{ plantingRef: "p", bins: "8", totalWeight: "70" }];
  html = await context.renderSummaryCard(summary, base, build(partial));
  assert.match(html, /計量済み：8 基/);
  assert.match(html, /未計量：6 基/);
  assert.match(html, /70.0 kg/);
  assert.match(html, /平均重量（計量済み分）：8.75 kg\/基/);
  assert.match(html, /70.0%/);

  html = await context.renderSummaryCard(summary, { monthly: { "12": { yieldPerTan: 70 } } }, build([{ plantingRef: "p", bins: 8, totalWeight: 70.04 }]));
  assert.match(html, /100.1%/);

  html = await context.renderSummaryCard(summary, base, build([{ plantingRef: "p", bins: 14, totalWeight: 0 }]));
  assert.match(html, /未計量：0 基/);
  assert.match(html, /出荷重量：0.0 kg/);
  assert.match(html, /平均重量（計量済み分）：0.00/);

  html = await context.renderSummaryCard(summary, base, build([{ plantingRef: "p", bins: 15, totalWeight: 100 }]));
  assert.match(html, /要確認（計量済み基数が収穫基数を超過）/);
  html = await context.renderSummaryCard(summary, base, build([{ plantingRef: "p", bins: 8, totalWeight: "" }]));
  assert.match(html, /記録の基数・重量に不備/);
  assert.match(html, /反当たり収量（計量済み分）：—/);
  html = await context.renderSummaryCard(summary, base, null);
  assert.match(html, /計量状況を取得できませんでした。再読み込み/);
  assert.match(html, /収穫合計（サマリー）：14 基/);
});

test("weighing aggregation groups normalized lot IDs and rejects incomplete rows", () => {
  const context = vm.createContext({});
  vm.runInContext(moduleSource("common\\weighing-summary.js"), context);
  const data = context.buildWeighingSummaries(
    [{ plantingRef: " lot ", amount: 10 }, { plantingRef: "lot", amount: "4" }, { plantingRef: "", amount: 2 }],
    [{ plantingRef: "lot", bins: 3.5, totalWeight: 350 }, { plantingRef: "lot", bins: "4.5", totalWeight: 450 }]
  );
  const lot = context.weighingForRef(data, "lot");
  assert.equal(lot.harvested, 14);
  assert.equal(lot.weighed, 8);
  assert.equal(lot.weight, 800);
  assert.equal(lot.unweighed, 6);
  assert.equal(lot.unassigned, true);
  assert.equal(context.formatWeighingBins(0.1 + 0.2), "0.3");
  for (const bad of [{ bins: "", totalWeight: 1 }, { bins: 1, totalWeight: "" }, { bins: 1, totalWeight: -1 }]) {
    const invalid = context.buildWeighingSummaries([{ plantingRef: "x", amount: 1 }], [{ plantingRef: "x", ...bad }]);
    assert.match(context.weighingForRef(invalid, "x").error, /不備/);
  }
  assert.throws(() => context.buildWeighingSummaries([{ amount: 1 }], []), /収穫記録の列が不足/);
  assert.throws(() => context.buildWeighingSummaries([], [{ plantingRef: "x", bins: 1 }]), /出荷記録の列が不足/);
});

test("weighing loader propagates source failures instead of reporting unweighed zero", async () => {
  const context = vm.createContext({
    loadCSV: async path => {
      if (path.includes("weight")) throw new Error("offline");
      return [{ plantingRef: "p", amount: 1 }];
    },
  });
  vm.runInContext(moduleSource("common\\weighing-summary.js"), context);
  await assert.rejects(context.loadWeighingSummaries(), /offline/);
});

test("field card displays live measured bins even when stored summary is outdated", async () => {
  const context = vm.createContext({
    window: { currentRole: "staff" },
    location: { pathname: "/fields/index.html", search: "" },
    URLSearchParams,
    splitSeedRefs: value => String(value || "").split(/[\/／,]/).filter(Boolean),
    todayLocalYmd: () => "2026-12-17",
    calcAreaM2: () => 1000, calcAreaTan: () => 1,
    calcYieldPerTan: weight => weight.toFixed(1), calcUnitsPerTan: units => units,
    calcAvgWeight: (weight, units) => (weight / units).toFixed(2), calcDaysToHarvest: () => 60,
    getSeedlingSummary: () => ({}), loadNotesForPlantingRef: async () => [],
    renderCultivationOverviewCard: async () => "",
  });
  vm.runInContext(moduleSource("common\\summary-display.js"), context);
  vm.runInContext(moduleSource("common\\weighing-summary.js"), context);
  vm.runInContext(moduleSource("fields\\card-summary.js"), context);
  const summary = {
    plantingRef: "p", lastUpdated: "2026-12-01",
    planting: { seedRef: "A", plantDate: "2026-08-01", quantity: 14, spacing: {}, harvestPlanYM: "2026-12" },
    harvest: { count: 1, totalAmount: 12, firstDate: "2026-12-01", lastDate: "2026-12-01" },
    shipping: { count: 0, totalWeight: 0 },
  };
  const data = context.buildWeighingSummaries(
    [{ plantingRef: "p", amount: 14 }],
    [{ plantingRef: "p", bins: 8, totalWeight: 70 }]
  );
  const html = await context.renderSummaryCard(summary, { monthly: { "12": { yieldPerTan: 100 } } }, "field", "field", data);
  assert.match(html, /収穫合計：14 基/);
  assert.match(html, /未計量：6 基/);
  assert.match(html, /平均重量（計量済み分）：8.75 kg\/基/);
  assert.match(html, /サマリーと最新の収穫記録が異なります/);
});
