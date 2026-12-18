const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const read = path => readFileSync(join(__dirname, "..", "deploy", ...path), "utf8")
  .replace(/^import .*;\s*$/gm, "").replace(/^export /gm, "");
const context = vm.createContext({});
vm.runInContext(read(["common", "shipping-reconciliation.js"]), context);
vm.runInContext(read(["review", "review.js"]), context);

const planting = [{ plantingRef: "lot", field: "field", plantDate: "2026-01-01" }];
const harvest = [{ plantingRef: "lot", shippingDate: "2026-12-01", harvestDate: "2026-11-30", field: "field", amount: "3" }];
const weight = [{ plantingRef: "lot", shippingDate: "2026-12-01", field: "field", bins: "2", totalWeight: "500" }];

test("review separates unweighed and date-specific discrepancies", () => {
  const normal = context.buildRecordReview(planting, harvest, weight);
  assert.equal(normal.unweighed.length, 1);
  assert.equal(normal.unweighed[0].harvested - normal.unweighed[0].assigned, 1);
  const unknownDate = context.buildRecordReview(planting, harvest, [{ ...weight[0], shippingDate: "2026-12-02" }]);
  assert.equal(unknownDate.unweighed.length, 1);
  assert.equal(unknownDate.reconciliation.issues[0].shippingDate, "2026-12-02");
  assert.equal(unknownDate.reconciliation.issues[0].assigned, 2);
  const excess = context.buildRecordReview(planting, harvest, [{ ...weight[0], bins: "4" }]);
  assert.equal(excess.reconciliation.issues[0].harvested, 3);
  assert.equal(excess.reconciliation.issues[0].assigned, 4);
});

test("malformed source is reported rather than counted as zero", () => {
  assert.throws(() => context.buildRecordReview(planting, harvest, [{ ...weight[0], totalWeight: "" }]), /不備/);
  assert.throws(() => context.buildRecordReview(planting, [{ ...harvest[0], harvestDate: "2026-02-30" }], weight), /不備/);
  assert.throws(() => context.buildRecordReview([...planting, ...planting], harvest, weight), /重複/);
});

test("summary comparison checks counts, totals, dates and missing values", () => {
  const lot = context.buildRecordReview(planting, harvest, weight).lots.get("lot");
  const summary = {
    plantingRef: "lot",
    harvest: { count: 1, totalAmount: 3, firstDate: "2026-11-30", lastDate: "2026-11-30" },
    shipping: { count: 1, totalWeight: 500, firstDate: "2026-12-01", lastDate: "2026-12-01" }
  };
  assert.equal(context.summaryMismatch(lot, summary), false);
  assert.equal(context.summaryMismatch(lot, { ...summary, shipping: { ...summary.shipping, totalWeight: null } }), true);
  assert.equal(context.summaryMismatch(lot, { ...summary, harvest: { ...summary.harvest, lastDate: "2026-11-29" } }), true);
});

test("index failure keeps record results visible and reports summary as unavailable", async () => {
  const node = () => ({
    children: [], textContent: "",
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children = []; }
  });

  const status = node();
  const host = node();
  context.document = {
    getElementById: id => id === "review-status" ? status : host,
    createElement: node,
    createTextNode: text => ({ textContent: text })
  };
  context.console = { error() {} };
  context.loadStrictCsv = async path => ({
    rows: path.includes("/planting/") ? planting : path.includes("/harvest/") ? harvest : weight
  });
  context.fetch = async () => ({ ok: false, status: 403 });
  await context.initRecordReview();
  assert.match(status.textContent, /サマリーは確認できません/);
  assert.equal(host.children.length, 4);
  assert.match(host.children[1].children[0].textContent, /未計量/);
  assert.match(host.children[3].children[0].textContent, /確認不能/);
});

test("review displays the date, lot and quantities of a shipment exceeding its harvest", async () => {
  const node = () => ({
    children: [], textContent: "",
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    replaceChildren() { this.children = []; }
  });
  const status = node();
  const host = node();
  context.document = {
    getElementById: id => id === "review-status" ? status : host,
    createElement: node,
    createTextNode: text => ({ textContent: text })
  };
  context.console = { error() {} };
  context.loadStrictCsv = async path => ({
    rows: path.includes("/planting/") ? planting : path.includes("/harvest/") ? harvest : [{ ...weight[0], bins: "4" }]
  });
  context.fetch = async () => ({ ok: false, status: 403 });
  await context.initRecordReview();
  const issueText = host.children[0].children[1].children[0].children[0].textContent;
  assert.match(issueText, /2026-12-01.*lot.*収穫 3基 \/ 出荷 4基/);
});
