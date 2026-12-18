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

test("legacy same-day records deduct only their matching group", () => {
  const result = context.reconcileShipping(harvest.slice(0, 1), [weight("2026-12-01", 2)]);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 2);
  assert.equal(result.unresolved.length, 0);
});

test("changed-date legacy records remain unresolved and block the lot", () => {
  const result = context.reconcileShipping(harvest, [weight("2026-12-03", 2)]);
  assert.equal(result.unresolved.length, 1);
  assert.ok(result.blockedRefs.has("lot"));
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 0);
});

test("legacy same-day records with multiple possible source dates require confirmation", () => {
  const result = context.reconcileShipping(harvest, [weight("2026-12-01", 2)]);
  assert.equal(result.unresolved.length, 1);
  assert.ok(result.blockedRefs.has("lot"));
});

test("explicit split allocation works across dates without changing the shipped date", () => {
  const allocations = JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }, { shippingDate: "2026-12-02", bins: 1 }]);
  const result = context.reconcileShipping(harvest, [weight("2026-12-03", 3, allocations)]);
  assert.equal(result.unresolved.length, 0);
  assert.equal(result.groups.get("2026-12-01_lot").assigned, 2);
  assert.equal(result.groups.get("2026-12-02_lot").assigned, 1);
});

test("invalid or overallocated mappings are not treated as resolved", () => {
  for (const allocations of [
    "not-json",
    JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }]),
    JSON.stringify([{ shippingDate: "2026-12-01", bins: 4 }]),
    JSON.stringify([{ shippingDate: "2026-12-01", bins: 2 }, { shippingDate: "2026-12-01", bins: 2 }])
  ]) {
    const result = context.reconcileShipping(harvest, [weight("2026-12-03", 4, allocations)]);
    assert.equal(result.unresolved.length, 1);
    assert.ok(result.blockedRefs.has("lot"));
  }
});
