const EPSILON = 0.000001;

export function shippingGroupKey(date, ref) {
  return `${date}_${ref}`;
}

export function reconcileShipping(harvestRows, weightRows) {
  const groups = new Map();
  function getGroup(date, ref, field) {
    const key = shippingGroupKey(date, ref);
    if (!groups.has(key)) {
      groups.set(key, {
        key, shippingDate: date, plantingRef: ref, field,
        harvested: 0, assigned: 0, harvestCount: 0
      });
    }
    return groups.get(key);
  }

  for (const row of harvestRows) {
    const group = getGroup(row.shippingDate, row.plantingRef, row.field);
    group.harvested += Number(row.amount);
    group.harvestCount++;
  }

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
      allocations = [{ shippingDate: row.shippingDate, bins: Number(row.bins) }];
    }
    if (!reason) {
      const seen = new Set();
      let total = 0;
      for (const allocation of allocations) {
        const date = allocation?.shippingDate;
        const key = shippingGroupKey(date, row.plantingRef);
        const bins = allocation?.bins;
        const parsed = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
          ? new Date(`${date}T00:00:00Z`) : null;
        if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ||
            seen.has(key) || typeof bins !== "number" || !Number.isFinite(bins) || bins <= 0) {
          reason = "対応先または基数が不正です";
          break;
        }
        seen.add(key);
        total += bins;
      }
      if (!reason && Math.abs(total - Number(row.bins)) > EPSILON) reason = "対応基数の合計が出荷基数と一致しません";
    }
    if (reason) {
      unresolved.push({ index, row, reason });
    } else {
      for (const allocation of allocations) {
        getGroup(allocation.shippingDate, row.plantingRef, row.field).assigned += allocation.bins;
      }
    }
  });

  const issues = [...groups.values()]
    .filter(group => group.assigned > group.harvested + EPSILON)
    .map(group => ({
      ...group,
      reason: group.harvestCount ? "出荷基数が収穫基数を超えています" : "対応する収穫記録がありません"
    }));
  const blockedRefs = new Set(unresolved.map(item => item.row.plantingRef));
  return { groups, issues, unresolved, blockedRefs };
}
