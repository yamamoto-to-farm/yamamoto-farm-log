const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "shipping", "shipping.js"), "utf8")
  .replace(/^import[\s\S]*?;\r?\n/gm, "")
  .replace(/^export /gm, "");
const csvSource = readFileSync(join(__dirname, "..", "deploy", "common", "csv.js"), "utf8")
  .replace(/^export /gm, "");
const reconciliationSource = readFileSync(join(__dirname, "..", "deploy", "common", "shipping-reconciliation.js"), "utf8")
  .replace(/^export /gm, "");
const strictCsvSource = readFileSync(join(__dirname, "..", "deploy", "common", "strict-csv.js"), "utf8")
  .replace(/^export /gm, "");

function harness(weights) {
  const confirmations = [];
  const alerts = [];
  const previewChildren = [];
  const elements = {
    shippingDate: { value: "2026-11-13", addEventListener() {} },
    notes: { value: "" },
    weights: { value: weights },
    shippingSummary: { textContent: "" },
    allocationPreview: {
      replaceChildren() { previewChildren.length = 0; },
      appendChild(child) { previewChildren.push(child); }
    },
    saveShippingButton: { disabled: true },
    unweighedSummary: { textContent: "" },
    unweighedDays: { replaceChildren() {} },
    unweighedOverview: { open: false }
  };
  const context = vm.createContext({
    localStorage: { getItem: () => null },
    window: { currentHuman: "" },
    document: {
      getElementById: id => elements[id],
      createElement: tag => ({
        tag,
        textContent: "",
        children: [],
        appendChild(child) { this.children.push(child); }
      })
    },
    getMachineParam: () => "machine1",
    confirmSaveBeforeSubmit: async request => {
      confirmations.push(request);
      return false;
    },
    alert: message => alerts.push(message),
    console
  });
  context.readWeightSnapshot = async () => {
    const response = await context.fetch("/logs/weight/all.csv");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { content: await response.text(), revision: '"revision-1"' };
  };

  vm.runInContext(csvSource, context);
  vm.runInContext(reconciliationSource, context);
  context.Papa = {
    parse(text, options) {
      const columns = text.split(/\r?\n/, 1)[0].split(",").map(value => value.replace(/^"|"$/g, ""));
      return options.header
        ? { data: context.parseCsvText(text), errors: [] }
        : { data: [columns], errors: [] };
    }
  };
  vm.runInContext(strictCsvSource, context);
  vm.runInContext(source, context);
  vm.runInContext(`
    unshippedByKey = new Map([
      ["2026-11-13_ref1", { key: "2026-11-13_ref1", shippingDate: "2026-11-13", field: "西七根", plantingRef: "ref1", remainBins: 3 }],
      ["2026-11-13_ref2", { key: "2026-11-13_ref2", shippingDate: "2026-11-13", field: "三角畑", plantingRef: "ref2", remainBins: 1 }]
    ]);
    checkedOrder = ["2026-11-13_ref1", "2026-11-13_ref2"];
  `, context);

  return { context, elements, previewChildren, confirmations, alerts };
}

test("live summary previews ordered weight allocation and save confirmation", async () => {
  const { context, elements, previewChildren, confirmations } = harness("400\n600");

  context.refreshShippingSummary();
  await context.saveShipping();

  assert.match(elements.shippingSummary.textContent, /選択：2件 \/ 4基/);
  assert.match(elements.shippingSummary.textContent, /今回の計量：4基 \/ 1,000kg/);
  assert.deepEqual(
    previewChildren[1].children.map(item => item.textContent),
    ["西七根 / ref1：3基・700kg", "三角畑 / ref2：1基・300kg"]
  );
  assert.ok(confirmations[0].lines.includes("重量合計: 1,000kg"));
  assert.ok(confirmations[0].lines.includes("割当 西七根 / ref1: 3基 / 700kg"));
  assert.equal(elements.saveShippingButton.disabled, false);
});

test("partial weight input warns which selected bins will not be recorded", () => {
  const { context, elements } = harness("500");

  context.refreshShippingSummary();

  assert.match(elements.shippingSummary.textContent, /未計量：2基/);
  assert.equal(elements.saveShippingButton.disabled, false);
});

test("invalid weight entries are visible and prevent saving", async () => {
  const { context, elements, confirmations, alerts } = harness("500 abc");

  context.refreshShippingSummary();
  await context.saveShipping();

  assert.match(elements.shippingSummary.textContent, /入力エラー：abc/);
  assert.equal(elements.saveShippingButton.disabled, true);
  assert.equal(confirmations.length, 0);
  assert.match(alerts[0], /無効な入力/);
});

test("shipping save leaves completion to the summary update", async () => {
  const { context } = harness("400\n600");
  const completions = [];
  const queued = [];
  context.confirmSaveBeforeSubmit = async () => true;
  context.showSaveModal = () => {};
  context.updateSaveModal = () => {};
  context.completeSaveModal = message => completions.push(message);
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? 'shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3\n2026-11-13,ref2,三角畑,1'
      : 'shippingDate,plantingRef,field,bins,totalWeight'
  });
  context.Papa.unparse = () => "csv";
  context.replaceWeightSnapshot = async () => {};
  context.saveTimestampRows = async () => {};
  context.enqueueSummaryUpdate = ref => queued.push(ref);

  await context.saveShipping();

  assert.deepEqual(queued, ["ref1", "ref2"]);
  assert.deepEqual(completions, []);
});

test("failed, malformed or missing CSV records stop saving without replacement", async () => {
  for (const response of [
    { ok: false, status: 403 },
    { ok: true, text: async () => "" },
    { ok: true, text: async () => "unexpected,header\nx,y" },
  ]) {
    const { context } = harness("400\n600");
    const completions = [];
    let saves = 0;
    context.confirmSaveBeforeSubmit = async () => true;
    context.showSaveModal = () => {};
    context.completeSaveModal = message => completions.push(message);
    context.fetch = async () => response;
    context.replaceWeightSnapshot = async () => { saves++; };
    await context.saveShipping();
    assert.equal(saves, 0);
    assert.match(completions[0], /保存を中止/);
  }
});

test("network errors and invalid rows stop saving without replacement", async () => {
  for (const fetch of [
    async () => { throw new Error("offline"); },
    async url => ({
      ok: true,
      text: async () => url.includes("/harvest/")
        ? 'shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3'
        : 'shippingDate,plantingRef,field,bins,totalWeight\n2026-11-13,ref1,西七根,,100'
    })
  ]) {
    const { context } = harness("400\n600");
    const completions = [];
    let saves = 0;
    context.confirmSaveBeforeSubmit = async () => true;
    context.showSaveModal = () => {};
    context.completeSaveModal = message => completions.push(message);
    context.fetch = fetch;
    context.replaceWeightSnapshot = async () => { saves++; };
    await context.saveShipping();
    assert.equal(saves, 0);
    assert.match(completions[0], /保存を中止/);
  }
});

test("latest CSV is requested from the S3 origin and invalid dates are rejected", async () => {
  const { context } = harness("400");
  let requested;
  context.fetch = async url => {
    requested = url;
    return {
      ok: true,
      text: async () => "shippingDate,plantingRef,field,amount\n2026-02-30,ref1,西七根,1"
    };
  };
  await assert.rejects(context.loadCSV("/logs/harvest/all.csv"), /不備/);
  assert.match(requested, /^https:\/\/yamamoto-farm-log\.s3\.ap-northeast-1\.amazonaws\.com\/logs\/harvest\/all\.csv\?ts=/);
});

test("initial read failure clears selections and disables saving", async () => {
  const { context, elements } = harness("400");
  let dateChange;
  elements.shippingDate.addEventListener = (name, handler) => { if (name === "change") dateChange = handler; };
  elements.weights.addEventListener = () => {};
  elements.unshippedArea = { textContent: "" };
  context.todayLocalYmd = () => "2026-11-13";
  context.fetch = async () => ({ ok: false, status: 403 });
  context.initShippingPage();
  await new Promise(resolve => setImmediate(resolve));
  elements.shippingDate.value = "2026-11-14";
  dateChange();
  assert.match(elements.unshippedArea.textContent, /読み込めませんでした/);
  assert.match(elements.unweighedSummary.textContent, /読み込めませんでした/);
  assert.equal(elements.saveShippingButton.disabled, true);
});

test("replacement retains extra columns even when the previous CSV has no rows", async () => {
  const { context } = harness("400\n600");
  let columns;
  context.confirmSaveBeforeSubmit = async () => true;
  context.showSaveModal = () => {};
  context.updateSaveModal = () => {};
  context.completeSaveModal = () => {};
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? "shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3\n2026-11-13,ref2,三角畑,1"
      : "shippingDate,plantingRef,field,bins,totalWeight,extraColumn"
  });
  context.Papa.unparse = (rows, options) => { columns = options.columns; return "csv"; };
  context.replaceWeightSnapshot = async () => {};
  context.saveTimestampRows = async () => {};
  context.enqueueSummaryUpdate = () => {};

  await context.saveShipping();

  assert.ok(columns.includes("extraColumn"));
});

test("saving uses the confirmed selections and retains existing extra-column values", async () => {
  const { context } = harness("400\n600");
  let savedRows;
  let timestampRows;
  context.confirmSaveBeforeSubmit = async () => {
    vm.runInContext('checkedOrder = ["2026-11-13_ref2"]', context);
    return true;
  };
  context.showSaveModal = () => {};
  context.updateSaveModal = () => {};
  context.completeSaveModal = () => {};
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? "shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3\n2026-11-13,ref2,三角畑,1"
      : "shippingDate,plantingRef,field,bins,totalWeight,extraColumn\n2026-11-12,other,畑,1,100,keep"
  });
  context.Papa.unparse = rows => { savedRows = rows; return "csv"; };
  context.replaceWeightSnapshot = async () => {};
  context.saveTimestampRows = async rows => { timestampRows = rows; };
  context.enqueueSummaryUpdate = () => {};

  await context.saveShipping();

  assert.equal(savedRows[0].extraColumn, "keep");
  assert.deepEqual(Array.from(savedRows.slice(1), row => row.plantingRef), ["ref1", "ref2"]);
  assert.equal(timestampRows.length, 2);
});

test("shipment date must match the selected harvest application date", async () => {
  const { context, elements } = harness("400\n600");
  const alerts = [];
  let confirmations = 0;
  let saves = 0;
  elements.shippingDate.value = "2026-11-14";
  context.alert = message => alerts.push(message);
  context.confirmSaveBeforeSubmit = async () => { confirmations++; return true; };
  context.replaceWeightSnapshot = async () => { saves++; };
  await context.saveShipping();
  assert.equal(confirmations, 0);
  assert.equal(saves, 0);
  assert.match(alerts[0], /出荷申請日と出荷日が一致しません/);
});

test("a shipment date changed after confirmation stops saving", async () => {
  const { context, elements } = harness("400\n600");
  let completion;
  context.confirmSaveBeforeSubmit = async () => {
    elements.shippingDate.value = "2026-11-14";
    return true;
  };
  context.showSaveModal = () => {};
  context.completeSaveModal = message => { completion = message; };
  context.replaceWeightSnapshot = async () => assert.fail("must not save");
  await context.saveShipping();
  assert.match(completion, /出荷日が変更されました/);
});

test("unweighed selection follows the shipping date without blocking a lot's other dates", async () => {
  const { context, elements } = harness("400");
  let dateChange;
  elements.shippingDate.addEventListener = (name, handler) => { if (name === "change") dateChange = handler; };
  elements.weights.addEventListener = () => {};
  const makeNode = () => ({
    children: [], dataset: {}, textContent: "",
    setAttribute() {},
    replaceChildren() { this.children = []; },
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    addEventListener() {}
  });
  elements.unshippedArea = makeNode();
  elements.unweighedDays = makeNode();
  Object.defineProperty(elements.unshippedArea, "innerHTML", {
    set() { this.children = []; this.textContent = ""; }
  });
  elements.unresolvedArea = { hidden: false, textContent: "" };
  context.document.createElement = makeNode;
  context.document.createTextNode = text => ({ textContent: text });
  context.document.querySelectorAll = () => [];
  context.todayLocalYmd = () => "2026-11-13";
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? "shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3\n2026-11-14,ref1,西七根,2"
      : "shippingDate,plantingRef,field,bins,totalWeight\n2026-11-13,ref1,西七根,1,100"
  });
  context.initShippingPage();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.unresolvedArea.hidden, true);
  assert.match(elements.unshippedArea.children[0].children[0].children[1].textContent, /2026-11-13.*未計量 2 基/);
  elements.shippingDate.value = "2026-11-14";
  dateChange();
  assert.match(elements.unshippedArea.children[0].children[0].children[1].textContent, /2026-11-14.*未計量 2 基/);
  assert.equal(elements.saveShippingButton.disabled, true);
});

test("overview totals remaining bins by date and safely switches input without mixing dates", async () => {
  const { context, elements } = harness("");
  function makeNode() {
    return {
      children: [], dataset: {}, textContent: "", listeners: {},
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); },
      replaceChildren() { this.children = []; this.textContent = ""; },
      setAttribute(key, value) { this[key] = value; },
      addEventListener(name, fn) { this.listeners[name] = fn; }
    };
  }
  elements.unweighedDays = makeNode();
  elements.unweighedOverview.open = true;
  elements.unshippedArea = makeNode();
  Object.defineProperty(elements.unshippedArea, "innerHTML", {
    set() { this.children = []; this.textContent = ""; }
  });
  elements.unresolvedArea = { hidden: false, textContent: "" };
  elements.shippingDate.scrollIntoView = () => { elements.shippingDate.scrolled = true; };
  elements.shippingDate.focus = () => { elements.shippingDate.focused = true; };
  elements.weights.addEventListener = () => {};
  context.document.createElement = makeNode;
  context.document.createTextNode = text => ({ textContent: text });
  context.document.querySelectorAll = () => [];
  context.todayLocalYmd = () => "2026-11-15";
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? "shippingDate,plantingRef,field,amount\n2026-11-15,ref3,北,5\n2026-11-13,ref1,西,3\n2026-11-13,ref2,東,1.5"
      : "shippingDate,plantingRef,field,bins,totalWeight\n2026-11-13,ref1,西,1,100"
  });
  vm.runInContext("checkedOrder=[]", context);
  context.initShippingPage();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.unweighedSummary.textContent, /2日分・合計 8.5基/);
  assert.equal(elements.unweighedDays.children.length, 2);
  vm.runInContext("renderUnweighedOverview(true);", context);
  assert.match(elements.unweighedSummary.textContent, /8.5基（確認できた分）/);
  vm.runInContext("renderUnweighedOverview(false);", context);
  const [first, second] = elements.unweighedDays.children;
  assert.match(first.children[0].textContent, /2026-11-13.*西・東.*3.5基/);
  assert.match(second.children[0].textContent, /2026-11-15.*北.*5基/);
  assert.equal(first.children[1]["aria-label"], "2026-11-13の未計量を入力する");
  vm.runInContext('checkedOrder=["2026-11-15_ref3"]', context);
  elements.weights.value = "500";
  elements.notes.value = "メモ";
  context.confirm = () => false;
  first.children[1].listeners.click();
  assert.equal(elements.shippingDate.value, "2026-11-15");
  assert.equal(elements.weights.value, "500");
  assert.equal(elements.unweighedOverview.open, true);
  context.confirm = () => true;
  first.children[1].listeners.click();
  assert.equal(elements.shippingDate.value, "2026-11-13");
  assert.equal(elements.weights.value, "");
  assert.equal(elements.notes.value, "");
  assert.equal(elements.unweighedOverview.open, false);
  assert.equal(elements.shippingDate.focused, true);
  assert.equal(elements.shippingDate.scrolled, true);
  assert.deepEqual(Array.from(vm.runInContext("checkedOrder", context)), []);
  assert.match(elements.unshippedArea.children[0].children[0].children[1].textContent, /2026-11-13.*未計量 2 基/);
  assert.equal(elements.saveShippingButton.disabled, true);
  elements.weights.value = "600";
  context.confirm = () => assert.fail("same date must not discard input");
  first.children[1].listeners.click();
  assert.equal(elements.weights.value, "600");
  vm.runInContext("availableUnshipped=[];renderUnweighedOverview(false);", context);
  assert.match(elements.unweighedSummary.textContent, /未計量なし/);
  vm.runInContext("renderUnweighedOverview(true);", context);
  assert.match(elements.unweighedSummary.textContent, /確認できない記録あり/);
});

test("a concurrent weight edit stops the save without clearing the input", async () => {
  const { context, elements } = harness("400\n600");
  let completion;
  let revision;
  context.confirmSaveBeforeSubmit = async () => true;
  context.showSaveModal = () => {};
  context.completeSaveModal = message => { completion = message; };
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? "shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,3\n2026-11-13,ref2,三角畑,1"
      : "shippingDate,plantingRef,field,bins,totalWeight"
  });
  context.Papa.unparse = () => "csv";
  context.replaceWeightSnapshot = async (csv, expected) => {
    revision = expected;
    throw new Error("別の更新があります");
  };
  context.saveTimestampRows = async () => assert.fail("timestamp must not be written");
  await context.saveShipping();
  assert.equal(revision, '"revision-1"');
  assert.match(completion, /別の更新/);
  assert.equal(elements.weights.value, "400\n600");
});

test("invalid shipping date prevents confirmation and saving", async () => {
  const { context, elements, confirmations, alerts } = harness("400");
  elements.shippingDate.value = "";
  await context.saveShipping();
  assert.equal(confirmations.length, 0);
  assert.match(alerts[0], /出荷日/);
});

test("a changed selected amount stops saving before replacement", async () => {
  const { context } = harness("400\n600");
  const completions = [];
  let saves = 0;
  context.confirmSaveBeforeSubmit = async () => true;
  context.showSaveModal = () => {};
  context.completeSaveModal = message => completions.push(message);
  context.fetch = async url => ({
    ok: true,
    text: async () => url.includes("/harvest/")
      ? 'shippingDate,plantingRef,field,amount\n2026-11-13,ref1,西七根,2\n2026-11-13,ref2,三角畑,1'
      : 'shippingDate,plantingRef,field,bins,totalWeight'
  });
  context.replaceWeightSnapshot = async () => { saves++; };
  await context.saveShipping();
  assert.equal(saves, 0);
  assert.match(completions[0], /変更されました/);
});

test("excess weight entries are identified and prevent saving", async () => {
  const { context, elements, confirmations, alerts } = harness("100 200 300");

  context.refreshShippingSummary();
  await context.saveShipping();

  assert.match(elements.shippingSummary.textContent, /重量入力が1件多い/);
  assert.equal(elements.saveShippingButton.disabled, true);
  assert.equal(confirmations.length, 0);
  assert.match(alerts[0], /多すぎます/);
});
