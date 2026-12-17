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

test("analysis card does not invent weight-derived metrics for unmeasured or ambiguous records", async () => {
  const context = vm.createContext({
    splitSeedRefs: value => String(value || "").split(/[\/／,]/).filter(Boolean),
    calcAreaM2: () => 1000, calcAreaTan: () => 1,
    calcYieldPerTan: weight => weight, calcUnitsPerTan: units => units,
    calcAvgWeight: (weight, units) => weight / units, calcDaysToHarvest: () => 60,
    getSeedlingSummary: () => ({}), loadNotesForPlantingRef: async () => [],
  });
  vm.runInContext(moduleSource("common\\summary-display.js"), context);
  vm.runInContext(moduleSource("analysis\\card-summary.js"), context);
  const summary = {
    plantingRef: "p", lastUpdated: "2026-12-01",
    planting: { seedRef: "A", plantDate: "2026-08-01", quantity: 14, spacing: {}, harvestPlanYM: "2026-12" },
    harvest: { count: 1, totalAmount: 14, firstDate: "2026-12-01", lastDate: "2026-12-01" },
    shipping: { count: 0, totalWeight: 0 },
  };
  const base = { monthly: { "12": { yieldPerTan: 100 } } };
  let html = await context.renderSummaryCard(summary, base);
  assert.match(html, /出荷重量：記録なし/);
  assert.match(html, /反当たり収量：—/);
  assert.match(html, /seedRef=A/);
  summary.shipping = { count: 1, totalWeight: 0 };
  html = await context.renderSummaryCard(summary, base);
  assert.match(html, /未入力分を含む可能性/);
  assert.match(html, /反当たり収量：—/);
  summary.shipping = { count: 1, totalWeight: 70 };
  html = await context.renderSummaryCard(summary, base);
  assert.match(html, /70.0 kg/);
  assert.match(html, /途中集計/);
  assert.match(html, /70.0%/);
});
