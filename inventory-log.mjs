const BRANCH_NAMES = Object.freeze({
  prime: "DERM ESTETIKA PRIME",
  "face-body-center": "DERM ESTETIKA FACE AND BODY CENTER"
});
const LOG_REASONS = new Set([
  "sale",
  "void",
  "manual_adjustment",
  "initial_stock",
  "inventory_deleted"
]);

export function createInventoryLogRecord({
  ownerUid,
  actorUid,
  actorEmail,
  inventoryItemId,
  name,
  unit,
  beforeQuantity,
  afterQuantity,
  reason,
  branchId,
  branchName,
  saleId = "",
  receiptNo = "",
  timestamp
}) {
  if (typeof ownerUid !== "string" || !ownerUid
    || typeof actorUid !== "string" || !actorUid
    || ownerUid !== actorUid
    || typeof actorEmail !== "string"
    || typeof inventoryItemId !== "string" || !inventoryItemId
    || typeof name !== "string" || !name
    || typeof unit !== "string" || !unit
    || !Number.isSafeInteger(beforeQuantity) || beforeQuantity < 0
    || !Number.isSafeInteger(afterQuantity) || afterQuantity < 0
    || !LOG_REASONS.has(reason)
    || typeof branchId !== "string"
    || typeof branchName !== "string"
    || (branchId && BRANCH_NAMES[branchId] !== branchName)
    || (!branchId && branchName !== "Unassigned / legacy")
    || typeof saleId !== "string"
    || typeof receiptNo !== "string"
    || timestamp === undefined) {
    throw new Error("Inventory audit log details are invalid.");
  }
  const changeQuantity = afterQuantity - beforeQuantity;
  if (!Number.isSafeInteger(changeQuantity)
    || (changeQuantity === 0 && reason !== "inventory_deleted")) {
    throw new Error("Inventory audit log quantity change is invalid.");
  }
  const isSaleLog = reason === "sale" || reason === "void";
  if ((isSaleLog && (!saleId || !receiptNo))
    || (!isSaleLog && (saleId !== "" || receiptNo !== ""))) {
    throw new Error("Inventory audit log receipt details are invalid.");
  }
  return {
    ownerUid,
    actorUid,
    actorEmail,
    inventoryItemId,
    name,
    unit,
    beforeQuantity,
    afterQuantity,
    changeQuantity,
    reason,
    branchId,
    branchName,
    saleId,
    receiptNo,
    timestamp
  };
}
