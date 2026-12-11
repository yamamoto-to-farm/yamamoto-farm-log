const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const read = file => readFileSync(join(__dirname, "..", "deploy", ...file.split("/")), "utf8");
const strip = source => source.replace(/^import[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");
function setup() {
  const nodes = new Map(), writes = [];
  const el = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", textContent: "", innerHTML: "", disabled: false,
      validity: { badInput: false }, classList: { toggle() {} },
      querySelectorAll: () => [], focus() {}, close() { this.open = false; }, showModal() { this.open = true; },
    });
    return nodes.get(id);
  };
  const context = vm.createContext({
    console: { warn() {}, error() {} }, window: { addEventListener() {} }, URLSearchParams,
    loadJSON: async () => ({}), loadCSV: async () => [], normalizeKeys: rows => rows,
    loadPlantingOutlooks: async () => ({ schemaVersion: 1, lots: {} }),
    monthlyOutlookTotal: () => ({ units: 0, count: 0, unknown: 0, overrun: 0 }),
    document: { getElementById: el }, showSaveResult: async message => { context.result = message; },
    saveApiRequest: async (path, body) => context.fetch(path, {
      method: "POST", body: JSON.stringify(body)
    }),
    fetch: async (url, options) => {
      if (options?.method === "PUT") { writes.push(JSON.parse(options.body)); return { ok: true }; }
      if (options?.method === "POST") return { ok: true, json: async () => ({ url: "https://fixture.invalid" }) };
      return { ok: true, json: async () => ({ days: {}, memo: "" }) };
    },
  });
  vm.runInContext(strip(read("schedule/work-plan/work-plan.js")), context);
  vm.runInContext('ym="2026-12"; editingDate="2026-12-16"; loadReady=true; canEdit=true; data={days:{},shipments:{}};', context);
  return { context, el, writes };
}
function workRow(date, type = "harvest") {
  return {
    dataset: { type, src: "original-import" },
    querySelector(selector) {
      return {
        ".wp-row-date": { value: date, checkValidity: () => true },
        ".wp-row-note": { value: "field A" },
        ".wp-task-custom": { value: "自由な作業" },
      }[selector];
    },
  };
}
test("shipment belongs to the selected date and never follows a moved harvest", async () => {
  const { context, el, writes } = setup();
  vm.runInContext('data.days["2026-12-16"]=[{type:"harvest",note:"old"}];', context);
  el("day-rows").querySelectorAll = () => [workRow("2026-12-15")];
  el("shipment-count").value = "12";
  context.applyDay();
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), 12);
  assert.equal(vm.runInContext('data.shipments["2026-12-15"]', context), undefined);
  assert.equal(vm.runInContext('data.days["2026-12-15"][0].src', context), "original-import");
  assert.match(el("calendar").innerHTML, /出荷 12基/);
  assert.equal(el("comparison-registered").textContent, "12基");
  assert.match(el("comparison-registered-note").textContent, /未保存/);
  await context.save();
  assert.equal(writes[0].shipments["2026-12-16"], 12);
  assert.equal(writes[0].days["2026-12-15"][0].type, "harvest");
  assert.equal(Object.hasOwn(writes[0], "comparison"), false);
  assert.doesNotMatch(el("comparison-registered-note").textContent, /未保存/);
});
test("blank removes shipping only, zero is explicit, and invalid quantity preserves the draft", () => {
  const { context, el } = setup();
  vm.runInContext('data.shipments={"2026-12-16":10,"2026-12-20":8};', context);
  el("shipment-count").value = "1.5";
  context.applyDay();
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), 10);
  assert.match(el("day-error").textContent, /整数/);
  el("shipment-count").value = "-1";
  context.applyDay();
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), 10);
  el("shipment-count").value = "0";
  context.applyDay();
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), 0);
  el("shipment-count").value = "";
  context.applyDay();
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), undefined);
  assert.equal(vm.runInContext('data.shipments["2026-12-20"]', context), 8);
});
test("old month JSON gains an empty shipment map without losing entries and unknown fields", async () => {
  const { context, writes } = setup();
  context.fetch = async (url, options) => {
    if (options?.method) {
      if (options.method === "PUT") { writes.push(JSON.parse(options.body)); return { ok: true }; }
      return { ok: true, json: async () => ({ url: "https://fixture.invalid" }) };
    }
    return { ok: true, json: async () => ({
      days: { "2026-12-01": [{ type: "harvest", note: "old" }] }, memo: "existing", future: "keep",
    }) };
  };
  await context.load();
  await context.save();
  assert.deepEqual(writes[0].shipments, {});
  assert.equal(writes[0].future, "keep");
  assert.equal(writes[0].days["2026-12-01"][0].note, "old");
});
test("monthly contract is saved independently from daily shipments and compared without assuming registration", async () => {
  const { context, el, writes } = setup();
  vm.runInContext('data.shipments={"2026-12-16":10,"2026-12-20":8};', context);
  el("contract-units").value = "18";
  context.updateContractUnits();
  assert.equal(el("comparison-contract-gap").textContent, "登録済み出荷予定 − 出荷契約数：0基");
  el("contract-units").value = "15";
  context.updateContractUnits();
  assert.equal(el("comparison-contract-gap").textContent, "登録済み出荷予定 − 出荷契約数：+3基");
  await context.refreshComparison();
  await context.save();
  assert.equal(writes[0].contractUnits, 15);
  assert.deepEqual(writes[0].shipments, { "2026-12-16": 10, "2026-12-20": 8 });
  context.fetch = async (url, options) => {
    if (options?.method === "PUT") { writes.push(JSON.parse(options.body)); return { ok: true }; }
    if (options?.method === "POST") return { ok: true, json: async () => ({ url: "https://fixture.invalid" }) };
    return { ok: true, json: async () => writes[0] };
  };
  await context.load();
  assert.equal(el("contract-units").value, 15);
  assert.equal(el("comparison-contract-gap").textContent, "登録済み出荷予定 − 出荷契約数：+3基");
  el("contract-units").value = "0";
  context.updateContractUnits();
  assert.equal(el("comparison-contract-gap").textContent, "登録済み出荷予定 − 出荷契約数：+18基");
  el("contract-units").value = "";
  context.updateContractUnits();
  assert.match(el("comparison-contract-gap").textContent, /数量が揃っていません/);
  await context.save();
  assert.equal(writes[1].contractUnits, null);
});
test("invalid contract input blocks saving and invalid stored data blocks overwriting", async () => {
  for (const raw of ["-1", "1.5", "1e2", "9007199254740992"]) {
    const { context, el, writes } = setup();
    el("contract-units").value = raw;
    context.updateContractUnits();
    assert.match(el("contract-error").textContent, /0以上の整数/);
    await context.save();
    assert.equal(writes.length, 0);
    assert.match(el("status").textContent, /0以上の整数/);
  }
  const { context, el, writes } = setup();
  context.fetch = async () => ({ ok: true, json: async () => ({ contractUnits: "12" }) });
  await context.load();
  await context.save();
  assert.equal(writes.length, 0);
  assert.equal(el("save").disabled, true);
  assert.match(el("status").textContent, /既存データ保護/);
});
test("contract input stays locked during save and is restored after a failure", async () => {
  const { context, el } = setup();
  el("contract-units").value = "12";
  context.updateContractUnits();
  let finish;
  context.fetch = async (url, options) => {
    if (options?.method === "PUT") return new Promise(resolve => { finish = resolve; });
    return { ok: true, json: async () => ({ url: "https://fixture.invalid" }) };
  };
  const pending = context.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(el("contract-units").disabled, true);
  finish({ ok: false, status: 500 });
  await pending;
  assert.equal(el("contract-units").disabled, false);
  assert.equal(el("contract-units").value, "12");
  assert.match(el("status").textContent, /保存に失敗/);
});
test("failed or malformed loads cannot overwrite the existing monthly plan", async () => {
  for (const response of [
    { ok: false, status: 403 },
    { ok: true, json: async () => ({ shipments: { "2026-12-32": 3 } }) },
    { ok: true, json: async () => ({ shipments: { "2026-12-01": "3" } }) },
  ]) {
    const { context, el, writes } = setup();
    context.fetch = async () => response;
    await context.load();
    await context.save();
    assert.equal(writes.length, 0);
    assert.equal(el("save").disabled, true);
    assert.match(el("status").textContent, /既存データ保護/);
  }
});
test("new month 404 is editable and rendering escapes custom task and notes", async () => {
  const { context, el } = setup();
  context.fetch = async () => ({ ok: false, status: 404 });
  await context.load();
  assert.equal(el("save").disabled, false);
  vm.runInContext('data.days={"2026-12-16":[{type:"other",task:"<img>",note:"<script>"}]};', context);
  context.render();
  assert.doesNotMatch(el("calendar").innerHTML, /<img>|<script>/);
  assert.match(el("calendar").innerHTML, /&lt;img&gt;/);
});
test("monthly editor reuses the daily task picker and shift calendar includes shipping quantities", () => {
  const source = read("schedule/work-plan/work-plan.js");
  assert.match(source, /import \{ openPlanTaskModal \} from "\/common\/work-plan-form.js/);
  assert.match(source, /onClose: \(\) => \{ element\("day-dialog"\).showModal\(\)/);
  assert.match(read("admin/shift/shift.js"), /workPlan\?\.shipments\?\.\[cell.date\]/);
  assert.match(read("schedule/work-plan/index.html"), /id="shipment-count" type="text" inputmode="numeric" pattern="\[0-9\]\*"/);
});
test("every shared task choice maps to a stable monthly type", () => {
  const { context } = setup();
  vm.runInContext(strip(read("common/work-plan-form.js")), context);
  const missing = vm.runInContext('PLAN_TASK_GROUPS.flatMap(([, tasks]) => tasks).filter(task => task !== "その他（自由入力）" && !TASK_TYPES[task])', context);
  assert.equal(missing.length, 0);
});
test("old other entries remain editable, while newly chosen custom tasks require a name", () => {
  const { context, el } = setup();
  const row = workRow("2026-12-16", "other");
  row.querySelector = selector => ({
    ".wp-row-date": { value: "2026-12-16", checkValidity: () => true },
    ".wp-row-note": { value: "既存のメモ" },
    ".wp-task-custom": { value: "" },
  }[selector]);
  row.dataset.legacyOther = "true";
  el("day-rows").querySelectorAll = () => [row];
  context.applyDay();
  assert.equal(vm.runInContext('data.days["2026-12-16"][0].note', context), "既存のメモ");
  delete row.dataset.legacyOther;
  el("shipment-count").value = "99";
  context.applyDay();
  assert.match(el("day-error").textContent, /作業内容/);
  assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), undefined);
});
test("different custom task names remain separate calendar labels", () => {
  const { context, el } = setup();
  vm.runInContext('data.days={"2026-12-16":[{type:"other",task:"点検"},{type:"other",task:"清掃"}]};', context);
  context.render();
  assert.match(el("calendar").innerHTML, />点検<\/span>/);
  assert.match(el("calendar").innerHTML, />清掃<\/span>/);
});
test("shift calendar renders shipments and escaped custom names alongside legacy tasks", () => {
  const source = read("admin/shift/shift.js");
  const nodes = {};
  const context = vm.createContext({
    element: id => nodes[id] ||= {},
    personColorMap: () => new Map(), getBase: () => ({}),
    buildCalendar: () => [[{ date: "2026-12-16", day: 16, items: [] }]],
    plan: { month: "2026-12", staff: [], requests: {} }, calMode: "plan",
    workPlan: {
      days: { "2026-12-16": [{ type: "other", task: "<点検>", note: '"メモ"' }, { type: "harvest" },
        { type: "shipping-work", task: "出荷調整", note: "<出荷メモ>" }] },
      shipments: { "2026-12-16": 12 },
    },
  });
  test("cleared monthly task is excluded without removing the contracted shipment", () => {
    const { context, el } = setup();
    vm.runInContext('data.days={"2026-12-16":[{type:"harvest"}]};', context);
    el("day-rows").querySelectorAll = () => [workRow("2026-12-16", "")];
    el("shipment-count").value = "12";
    context.applyDay();
    assert.equal(vm.runInContext('data.days["2026-12-16"]', context), undefined);
    assert.equal(vm.runInContext('data.shipments["2026-12-16"]', context), 12);
  });
  test("numeric keypad field rejects exponents, signs, unsafe integers and text without changing data", () => {
    for (const value of ["1e2", "+2", "2.0", "abc", "9007199254740992"]) {
      const { context, el } = setup();
      el("shipment-count").value = value;
      context.applyDay();
      assert.match(el("day-error").textContent, /整数/);
      assert.equal(vm.runInContext("Object.keys(data.shipments).length", context), 0);
    }
  });
  test("legacy monthly shipping labels display as shipping without changing the saved identifier", () => {
    const { context, el } = setup();
    vm.runInContext('data.days={"2026-12-16":[{type:"shipping-work",task:"出荷調整"}]};', context);
    context.render();
    assert.match(el("calendar").innerHTML, />出荷<\/span>/);
    assert.doesNotMatch(el("calendar").innerHTML, /出荷調整/);
    assert.equal(vm.runInContext('data.days["2026-12-16"][0].type', context), "shipping-work");
  });
  test("shared task picker clears selection, preserves cancel and highlights legacy shipping", () => {
    const nodes = {}, selections = [];
    let html = "", closed = 0, restored = 0;
    const context = vm.createContext({
      openModal: value => { html = value; }, closeModal: () => { closed++; },
      bindModalCloseEvents() {},
      document: {
        getElementById: id => nodes[id] ||= {},
        querySelectorAll: () => [],
      },
    });
    vm.runInContext(strip(read("common/work-plan-form.js")), context);
    const open = selected => context.openPlanTaskModal({
      selected, onSelect: value => selections.push(value), onClose: () => restored++,
    });
    open("出荷調整");
    assert.match(html, /data-plan-task="出荷" aria-pressed="true"/);
    assert.doesNotMatch(html, /出荷調整/);
    assert.equal((html.match(/<details open>/g) || []).length, 6);
    nodes["clear-plan-task"].onclick();
    assert.deepEqual(selections, [""]);
    assert.equal(closed, 1);
    assert.equal(restored, 1);
    open("収穫");
    nodes["close-plan-task"].onclick();
    assert.deepEqual(selections, [""]);
    assert.equal(restored, 2);
    open("__custom__");
    assert.match(html, /data-plan-task="__custom__" aria-pressed="true"/);
  });
  test("shipment editor follows the first shipping row only and preserves saved or draft quantities", () => {
    const { context, el } = setup();
    const row = workRow("2026-12-16", "harvest");
    let parent = null;
    row.appendChild = node => { parent = row; };
    el("day-dialog").insertBefore = () => { parent = "dialog"; };
    el("day-rows").querySelectorAll = () => [row];
    context.updateShipmentEditor();
    assert.equal(el("shipment-editor").hidden, true);
    row.dataset.type = "shipping-work";
    context.updateShipmentEditor();
    assert.equal(el("shipment-editor").hidden, false);
    assert.equal(parent, row);
    el("shipment-count").value = "12";
    row.dataset.type = "harvest";
    context.updateShipmentEditor();
    assert.equal(el("shipment-editor").hidden, false);
    assert.equal(parent, "dialog");
    assert.equal(el("shipment-count").value, "12");
    el("shipment-count").value = "";
    context.updateShipmentEditor();
    assert.equal(el("shipment-editor").hidden, true);
    vm.runInContext('data.shipments["2026-12-16"]=0;', context);
    context.updateShipmentEditor();
    assert.equal(el("shipment-editor").hidden, false);
  });
  test("each task uses a full-width multiline note and preserves multiline content on apply", () => {
    const { context, el } = setup();
    const row = workRow("2026-12-16");
    const original = row.querySelector;
    row.querySelector = selector => selector === ".wp-row-note"
      ? { value: "圃場A\n段取りを確認\n" + "あ".repeat(150) } : original(selector);
    el("day-rows").querySelectorAll = () => [row];
    context.applyDay();
    const note = vm.runInContext('data.days["2026-12-16"][0].note', context);
    assert.match(note, /圃場A\n段取りを確認/);
    assert.ok(note.length > 150);
    assert.match(read("schedule/work-plan/work-plan.js"), /<textarea class="wp-row-note" rows="3" maxlength="1000"/);
  });
  vm.runInContext(
    source.slice(source.indexOf("const WORK_LABELS"), source.indexOf("function currentScenario")) +
    source.slice(source.indexOf("function renderCalendar("), source.indexOf("function renderPersons(")),
    context,
  );
  context.renderCalendar([]);
  assert.match(nodes.calendar.innerHTML, /出荷 12基/);
  assert.match(nodes.calendar.innerHTML, /&lt;点検&gt;/);
  assert.match(nodes.calendar.innerHTML, /収穫/);
  assert.doesNotMatch(nodes.calendar.innerHTML, /<点検>/);
  assert.doesNotMatch(nodes.calendar.innerHTML, />出荷<\/div>/);
  assert.match(nodes.calendar.innerHTML, /出荷 12基<\/div>/);
  assert.match(nodes.calendar.innerHTML, /契約出荷予定 12基：&lt;出荷メモ&gt;/);
  vm.runInContext('workPlan.days["2026-12-16"]=[{type:"shipping-work"}];', context);
  context.renderCalendar([]);
  assert.equal((nodes.calendar.innerHTML.match(/class="wp-tags"/g) || []).length, 1);
  vm.runInContext('workPlan.shipments={};', context);
  context.renderCalendar([]);
  assert.match(nodes.calendar.innerHTML, />出荷<\/div>/);
});

test("monthly shipping quantity replaces the work pill without changing entries or hiding other work", () => {
  for (const count of [0, 8]) {
    const { context, el } = setup();
    vm.runInContext(`data.days={"2026-12-16":[
      {type:"shipping-work",task:"出荷調整",note:"<出荷メモ>"},
      {type:"shipping-work",task:"出荷",note:"追加メモ"},
      {type:"harvest",note:"収穫メモ"}]};data.shipments={"2026-12-16":${count}};`, context);
    context.render();
    const html = el("calendar").innerHTML;
    assert.equal((html.match(/class="wp-pill /g) || []).length, 2);
    assert.match(html, new RegExp(`>出荷 ${count}基</span>`));
    assert.match(html, /収穫メモ/);
    assert.match(html, /&lt;出荷メモ&gt;、追加メモ/);
    assert.equal(vm.runInContext('data.days["2026-12-16"].length', context), 3);
    vm.runInContext("data.shipments={};", context);
    context.render();
    assert.match(el("calendar").innerHTML, />出荷 ×2<\/span>/);
  }
});

test("monthly comparison reads crop-year plans without adding duplicate years or treating blanks as zero", () => {
  const { context } = setup();
  const annual = {
    "2025": {
      step1: { months: [{ month: "2026-01", targetUnits: "500" }, { month: "2026-12", targetUnits: "999" }] },
      step2: { rows: [{ month: "2026-01", targetUnits: "200" }, { month: "2026-01", targetUnits: "280" },
        { month: "2026-12", targetUnits: "999" }] },
    },
    "2026": {
      step1: { months: [{ month: "2026-12", targetUnits: "0" }] },
      step2: { rows: [{ month: "2026-12", targetUnits: "0" }] },
    },
  };
  const january = context.monthlyPlanTotals(annual, "2026-01");
  assert.equal(january.target.units, 500);
  assert.equal(january.planned.units, 480);
  const december = context.monthlyPlanTotals(annual, "2026-12");
  assert.equal(december.target.units, 0);
  assert.equal(december.planned.units, 0);
  assert.equal(context.monthlyPlanTotals(annual, "2026-11").target.units, null);
  annual["2026"].step1.months[0].targetUnits = "";
  annual["2026"].step2.rows.push({ month: "2026-12", targetUnits: "" });
  const incomplete = context.monthlyPlanTotals(annual, "2026-12");
  assert.equal(incomplete.target.units, null);
  assert.equal(incomplete.planned.units, null);
  assert.equal(incomplete.planned.empty, "一部未入力");
  annual["2026"].step2.rows[1].targetUnits = "-1";
  assert.throws(() => context.monthlyPlanTotals(annual, "2026-12"), /基数が不正/);
});

test("actual shipment units follow shipping date, preserve unknowns, and reject invalid monthly records", () => {
  const { context } = setup();
  const rows = [
    { shippingDate: "2026-12-01", bins: "12", harvestDate: "2026-11-30" },
    { shippingDate: "2026-12-02", bins: "8" },
    { shippingDate: "2026-11-30", bins: "100" },
  ];
  assert.equal(context.monthlyShippingTotal(rows, "2026-12").units, 20);
  assert.equal(context.monthlyShippingTotal([], "2026-12").units, null);
  assert.equal(context.monthlyShippingTotal([{ shippingDate: "2026-12-01", bins: "0" }], "2026-12").units, 0);
  assert.equal(context.monthlyShippingTotal([...rows, { shippingDate: "2026-12-03", bins: "" }], "2026-12").units, null);
  assert.throws(() => context.monthlyShippingTotal([{ shippingDate: "2026-12-32", bins: "1" }], "2026-12"), /日付が不正/);
  assert.throws(() => context.monthlyShippingTotal([{ shippingDate: "2026-12-03", bins: "bad" }], "2026-12"), /基数が不正/);
});

test("comparison source failures are visible and retry preserves unsaved plans and remaining sources", async () => {
  const { context, el, writes } = setup();
  vm.runInContext('data={days:{"2026-12-16":[{type:"harvest",note:"draft"}]},shipments:{"2026-12-16":450}};dirty=true;', context);
  el("memo").value = "unsaved memo";
  context.loadJSON = async () => { throw new Error("annual unavailable"); };
  context.loadCSV = async () => [{ shippingDate: "2026-12-01", bins: "200" }];
  await context.refreshComparison();
  assert.equal(el("comparison-target").textContent, "取得エラー");
  assert.match(el("comparison-errors").textContent, /年間計画.*annual unavailable/);
  assert.equal(el("comparison-actual").textContent, "200基");
  assert.equal(el("comparison-registered").textContent, "450基");
  assert.equal(el("comparison-shipping-gap").textContent, "登録済み出荷予定 − 出荷実績：+250基");
  context.loadJSON = async () => ({ "2026": {
    step1: { months: [{ month: "2026-12", targetUnits: "500" }] },
    step2: { rows: [{ month: "2026-12", targetUnits: "480" }] },
  } });
  await context.refreshComparison();
  assert.equal(el("comparison-errors").textContent, "");
  assert.equal(el("comparison-target").textContent, "500基");
  assert.equal(el("comparison-planned").textContent, "480基");
  assert.equal(el("comparison-plan-gap").textContent, "作付計画 − 当初目標：-20基");
  assert.match(el("comparison-registered-note").textContent, /未保存/);
  assert.equal(vm.runInContext('data.days["2026-12-16"][0].note', context), "draft");
  assert.equal(el("memo").value, "unsaved memo");
  assert.equal(writes.length, 0);
  assert.equal(el("comparison-kpi-link").href, "/performance/kpi-month.html?from=2026-12-01&to=2026-12-31");
  context.loadCSV = async () => { throw new Error("shipping unavailable"); };
  await context.refreshComparison();
  assert.equal(el("comparison-actual").textContent, "取得エラー");
  assert.equal(el("comparison-target").textContent, "500基");
  assert.match(el("comparison-shipping-gap").textContent, /数量が揃っていません/);
});

test("comparison distinguishes absent records from explicit zero and missing source files", async () => {
  const { context, el } = setup();
  await context.refreshComparison();
  assert.equal(el("comparison-target").textContent, "未設定");
  assert.equal(el("comparison-registered").textContent, "未登録");
  assert.equal(el("comparison-actual").textContent, "記録なし");
  vm.runInContext('data.shipments={"2026-12-16":0};', context);
  context.loadCSV = async () => [{ shippingDate: "2026-12-01", bins: "0" }];
  await context.refreshComparison();
  assert.equal(el("comparison-registered").textContent, "0基");
  assert.equal(el("comparison-actual").textContent, "0基");
  context.loadJSON = async () => { const error = new Error("not found"); error.status = 404; throw error; };
  await context.refreshComparison();
  assert.equal(el("comparison-target").textContent, "未作成");
  vm.runInContext('data.shipments={"2026-12-16":Number.MAX_SAFE_INTEGER,"2026-12-17":Number.MAX_SAFE_INTEGER};', context);
  context.render();
  assert.equal(el("comparison-registered").textContent, "集計エラー");
  assert.match(el("comparison-registered-note").textContent, /基数が不正/);
  assert.match(el("calendar").innerHTML, /出荷/);
});

test("late comparison requests cannot replace a different month's results", async () => {
  const { context, el } = setup();
  const annualRequests = [], weightRequests = [];
  context.loadJSON = () => new Promise(resolve => annualRequests.push(resolve));
  context.loadCSV = path => path.includes("/weight/") ? new Promise(resolve => weightRequests.push(resolve)) : Promise.resolve([]);
  const older = context.refreshComparison();
  vm.runInContext('ym="2027-01";', context);
  const newer = context.refreshComparison();
  annualRequests[1]({ "2026": { step1: { months: [{ month: "2027-01", targetUnits: "600" }] } } });
  weightRequests[1]([{ shippingDate: "2027-01-03", bins: "10" }]);
  await newer;
  assert.equal(el("comparison-target").textContent, "600基");
  annualRequests[0]({ "2026": { step1: { months: [{ month: "2026-12", targetUnits: "500" }] } } });
  weightRequests[0]([{ shippingDate: "2026-12-03", bins: "20" }]);
  await older;
  assert.equal(el("comparison-target").textContent, "600基");
  assert.equal(el("comparison-actual").textContent, "10基");
  assert.match(el("comparison-period").textContent, /2027年1月/);
  assert.equal(el("refresh-comparison").disabled, false);
});

test("workers retain the work calendar without fetching annual goals or shipment actuals", async () => {
  const { context, el } = setup();
  vm.runInContext("canEdit=false;", context);
  let requests = 0;
  context.loadJSON = context.loadCSV = async () => { requests++; return {}; };
  await context.load();
  await context.refreshComparison();
  assert.equal(requests, 0);
  assert.match(el("calendar").innerHTML, /wp-cal/);
  assert.match(read("schedule/work-plan/index.html"), /id="comparison-card"[^>]*hidden/);
});

test("a late monthly-plan response cannot overwrite the next month's calendar or comparison", async () => {
  const { context, el } = setup();
  const requests = [];
  context.fetch = () => new Promise(resolve => requests.push(resolve));
  const older = context.load();
  vm.runInContext('ym="2027-01";', context);
  const newer = context.load();
  requests[1]({ ok: true, json: async () => ({ days: {}, shipments: { "2027-01-03": 30 }, memo: "January" }) });
  await newer;
  requests[0]({ ok: true, json: async () => ({ days: {}, shipments: { "2026-12-03": 20 }, memo: "December" }) });
  await older;
  assert.equal(el("memo").value, "January");
  assert.equal(el("comparison-registered").textContent, "30基");
  assert.match(el("month-title").textContent, /2027年1月/);
});

test("landing forecasts require full confirmed coverage, add actuals only once, and surface shortfalls", async () => {
  const { context, el } = setup();
  vm.runInContext('data.shipments={"2026-12-16":450};', context);
  context.loadCSV = async path => path.includes("/weight/") ? [{ shippingDate: "2026-12-01", bins: "200" }] : [];
  context.monthlyOutlookTotal = () => ({ units: 20, count: 1, unknown: 0, overrun: 0 });
  await context.refreshComparison();
  assert.equal(el("comparison-landing").textContent, "220基");
  assert.equal(el("comparison-forecast-gap").textContent, "-230基");
  assert.match(el("comparison-forecast-gap-note").textContent, /不足見込み/);
  context.monthlyOutlookTotal = () => ({ units: 0, count: 1, unknown: 1, overrun: 0 });
  await context.refreshComparison();
  assert.equal(el("comparison-remaining").textContent, "未確認");
  assert.equal(el("comparison-landing").textContent, "未確定");
  context.monthlyOutlookTotal = () => ({ units: 0, count: 1, unknown: 0, overrun: 1 });
  await context.refreshComparison();
  assert.equal(el("comparison-landing").textContent, "未確定");
  assert.match(el("comparison-remaining-note").textContent, /要再確認/);
  context.monthlyOutlookTotal = () => ({ units: 20, count: 1, unknown: 0, overrun: 0 });
  context.loadCSV = async () => [];
  await context.refreshComparison();
  assert.equal(el("comparison-actual").textContent, "記録なし");
  assert.equal(el("comparison-landing").textContent, "20基");
  assert.match(el("comparison-landing-note").textContent, /未記録.*残り見込みのみ/);
});
