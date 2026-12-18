const EPSILON = 0.000001;

export function shippingGroupKey(date, ref) {
  return `${date}_${ref}`;
}

export function reconcileShipping(harvestRows, weightRows) {
  const groups = new Map();
  for (const row of harvestRows) {
    const key = shippingGroupKey(row.shippingDate, row.plantingRef);
    if (!groups.has(key)) {
      groups.set(key, {
        key, shippingDate: row.shippingDate, plantingRef: row.plantingRef,
        field: row.field, harvested: 0, assigned: 0
      });
    }
    groups.get(key).harvested += Number(row.amount);
  }

  const candidates = [];
  const unresolved = [];
  weightRows.forEach((row, index) => {
    let allocations;
    let reason = "";
    if (String(row.harvestAllocations || "").trim()) {
      try {
        allocations = JSON.parse(row.harvestAllocations);
      } catch {
        reason = "対応付けの形式が不正です";
      }
      if (!reason && (!Array.isArray(allocations) || !allocations.length)) reason = "対応付けが空です";
    } else {
      const key = shippingGroupKey(row.shippingDate, row.plantingRef);
      const matchingGroups = [...groups.values()].filter(group => group.plantingRef === row.plantingRef);
      if (groups.has(key) && matchingGroups.length === 1) {
        allocations = [{ shippingDate: row.shippingDate, bins: Number(row.bins) }];
      } else {
        reason = "元の収穫日が不明です";
      }
    }
    if (!reason) {
      const seen = new Set();
      let total = 0;
      for (const allocation of allocations) {
        const key = shippingGroupKey(allocation?.shippingDate, row.plantingRef);
        const bins = allocation?.bins;
        if (!groups.has(key) || seen.has(key) || typeof bins !== "number" || !Number.isFinite(bins) || bins <= 0) {
          reason = "対応先または基数が不正です";
          break;
        }
        seen.add(key);
        total += bins;
      }
      if (!reason && Math.abs(total - Number(row.bins)) > EPSILON) reason = "対応基数の合計が出荷基数と一致しません";
    }
    if (reason) unresolved.push({ index, row, reason });
    else candidates.push({ index, row, allocations });
  });

  const totals = new Map();
  for (const item of candidates) {
    for (const allocation of item.allocations) {
      const key = shippingGroupKey(allocation.shippingDate, item.row.plantingRef);
      totals.set(key, (totals.get(key) || 0) + allocation.bins);
    }
  }
  for (const item of candidates) {
    const overallocated = item.allocations.some(allocation => {
      const key = shippingGroupKey(allocation.shippingDate, item.row.plantingRef);
      return totals.get(key) > groups.get(key).harvested + EPSILON;
    });
    if (overallocated) {
      unresolved.push({ index: item.index, row: item.row, reason: "対応基数が収穫基数を超えています" });
      continue;
    }
    for (const allocation of item.allocations) {
      const key = shippingGroupKey(allocation.shippingDate, item.row.plantingRef);
      groups.get(key).assigned += allocation.bins;
    }
  }
  const blockedRefs = new Set(unresolved.map(item => item.row.plantingRef));
  return { groups, unresolved, blockedRefs };
}
