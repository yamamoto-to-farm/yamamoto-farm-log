const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "..", "deploy", "common", "shipping-reconciliation.js"), "utf8")
  .replace(/^export /gm, "");
const context = vm.createContext({});
vm.runInContext(source, context);

const harvest = [
  { shippingDate: "2026-12-01", plantingRef: "lot", field: "field", amount: "3" },
  { shippingDate: "2026-12-02", plantingRef: "lot", field: "field", amount: "2" }
];
const weight = (shippingDate, bins, allocations = "") => ({
  shippingDate, plantingRef: "lot", bins: String(bins), harvestAllocations: allocations
});

test("legacy records match by date and lot even when a lot has multiple harvest dates", () => {
  const result = context.reconcileShipping(harvest, [weight("2026-12-01", 2), weight("2026-12-02", 1)]);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 2);
  assert.equal(result.groups.get("2026-12-02_lot").assigned, 1);
  assert.equal(result.issues.length, 0);
  assert.equal(result.unresolved.length, 0);
});

test("multiple harvests and partial shipments on the same date are summed", () => {
  const rows = [
    { ...harvest[0], amount: "1" },
    { ...harvest[0], amount: "3" },
    harvest[1]
  ];
  const result = context.reconcileShipping(rows, [weight("2026-12-01", 1), weight("2026-12-01", 2)]);
  assert.equal(result.groups.get("2026-12-01_lot").harvested, 4);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 3);
  assert.equal(result.issues.length, 0);
});

test("missing harvests are reported by date without blocking another date of the same lot", () => {
  const result = context.reconcileShipping(harvest, [weight("2026-12-03", 2)]);
  assert.equal(result.issues.length, 1);
  assert.match(result.issues[0].reason, /収穫記録がありません/);
  assert.equal(result.issues[0].harvested, 0);
  assert.equal(result.issues[0].assigned, 2);
  assert.equal(result.blockedRefs.has("lot"), false);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 0);
});

test("harvest and shipment totals are checked per date even when the lot total is sufficient", () => {
  const result = context.reconcileShipping(harvest, [weight("2026-12-01", 2), weight("2026-12-01", 2)]);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].shippingDate, "2026-12-01");
  assert.equal(result.issues[0].harvested, 3);
  assert.equal(result.issues[0].assigned, 4);
  assert.match(result.issues[0].reason, /超えています/);
  assert.equal(result.groups.get("2026-12-02_lot").assigned, 0);
});

test("explicit split allocation works across dates without changing the shipped date", () => {
  const allocations = JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }, { shippingDate: "2026-12-02", bins: 1 }]);
  const result = context.reconcileShipping(harvest, [weight("2026-12-03", 3, allocations)]);
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 2);
  assert.equal(result.groups.get("2026-12-02_lot").assigned, 1);
});

test("existing split mappings preserve valid deductions when one source harvest is deleted", () => {
  const allocations = JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }, { shippingDate: "2026-12-02", bins: 1 }]);
  const result = context.reconcileShipping(harvest.slice(0, 1), [weight("2026-12-03", 3, allocations)]);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 2);
  assert.equal(result.issues[0].shippingDate, "2026-12-02");
  assert.match(result.issues[0].reason, /収穫記録がありません/);
  assert.equal(result.unresolved.length, 0);
});

test("valid saved allocation exceeding a corrected harvest remains assigned and is reported", () => {
  const allocations = JSON.stringify([{ shippingDate: "2026-12-01", bins: 4 }]);
  const result = context.reconcileShipping(harvest, [weight("2026-12-01", 4, allocations)]);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 4);
  assert.equal(result.issues.length, 1);
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.blockedRefs.has("lot"), false);
});

test("invalid saved allocations remain visible and block the affected lot", () => {
  for (const allocations of [
    "not-json",
    JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }]),
    JSON.stringify([{ shippingDate: "2026-02-30", bins: 4 }]),
    JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }, { shippingDate: "2026-12-01", bins: 2 }])
  ]) {
    const result = context.reconcileShipping(harvest, [weight("2026-12-03", 4, allocations)]);
    assert.equal(result.unresolved.length, 1);
    assert.ok(result.blockedRefs.has("lot"));
  }
});
