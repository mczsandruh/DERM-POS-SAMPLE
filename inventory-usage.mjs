export function aggregateInventoryUsage(cart) {
  const usageByItemId = new Map();
  cart.forEach((item) => {
    (item.service.inventoryUsage || []).forEach((usage) => {
      if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0
        || !Number.isSafeInteger(usage.quantity) || usage.quantity <= 0
        || typeof usage.inventoryItemId !== "string" || !usage.inventoryItemId) {
        throw new Error(`Invalid inventory usage configured for ${item.service.name}.`);
      }
      const quantity = usage.quantity * item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity <= 0) {
        throw new Error(`Inventory usage is too large for ${usage.name}.`);
      }
      const existing = usageByItemId.get(usage.inventoryItemId);
      const total = (existing?.quantity || 0) + quantity;
      if (!Number.isSafeInteger(total)) {
        throw new Error(`Inventory usage is too large for ${usage.name}.`);
      }
      usageByItemId.set(usage.inventoryItemId, {
        inventoryItemId: usage.inventoryItemId,
        name: usage.name,
        unit: usage.unit,
        quantity: total
      });
    });
  });
  return [...usageByItemId.values()];
}

export function calculateInventoryDeduction(requiredQuantity, availableQuantity) {
  if (!Number.isSafeInteger(requiredQuantity) || requiredQuantity <= 0) {
    throw new Error("Required inventory quantity must be a positive whole number.");
  }
  if (availableQuantity === null) {
    return {
      deductedQuantity: 0,
      shortfallQuantity: requiredQuantity,
      missing: true
    };
  }
  if (!Number.isSafeInteger(availableQuantity) || availableQuantity < 0) {
    throw new Error("Available inventory quantity must be a non-negative whole number.");
  }
  const deductedQuantity = Math.min(availableQuantity, requiredQuantity);
  return {
    deductedQuantity,
    shortfallQuantity: requiredQuantity - deductedQuantity,
    missing: false
  };
}

export function calculateRestoredInventoryQuantity(currentQuantity, deductedQuantity) {
  if (!Number.isSafeInteger(currentQuantity) || currentQuantity < 0
    || !Number.isSafeInteger(deductedQuantity) || deductedQuantity < 0) {
    throw new Error("Inventory restore quantities must be non-negative whole numbers.");
  }
  const restoredQuantity = currentQuantity + deductedQuantity;
  if (!Number.isSafeInteger(restoredQuantity)) {
    throw new Error("Restored inventory quantity is too large.");
  }
  return restoredQuantity;
}
