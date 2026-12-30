export function roundMoney(amount) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount)) return 0;
  return Math.round((numericAmount + Number.EPSILON) * 100) / 100;
}

export function calculateTotals(subtotal, discountValue, discountMode) {
  const rawSubtotal = Number(subtotal);
  const rawDiscount = Number(discountValue);
  const safeSubtotal = Number.isFinite(rawSubtotal) ? Math.max(0, rawSubtotal) : 0;
  const enteredDiscount = Number.isFinite(rawDiscount) ? Math.max(0, rawDiscount) : 0;
  const discount = discountMode === "percent"
    ? safeSubtotal * Math.min(enteredDiscount, 100) / 100
    : Math.min(enteredDiscount, safeSubtotal);
  const roundedDiscount = roundMoney(Math.max(0, discount));
  return { subtotal: safeSubtotal, discount: roundedDiscount, total: Math.max(0, safeSubtotal - roundedDiscount) };
}

export function allocateDiscount(lineAmounts, discount) {
  const amounts = lineAmounts.map((amount) => {
    const numericAmount = Number(amount);
    return Number.isFinite(numericAmount) ? Math.max(0, numericAmount) : 0;
  });
  const subtotal = amounts.reduce((sum, amount) => sum + amount, 0);
  const numericDiscount = Number(discount);
  const safeDiscount = Number.isFinite(numericDiscount) ? Math.max(0, numericDiscount) : 0;
  const totalDiscount = roundMoney(Math.min(safeDiscount, subtotal));
  let allocated = 0;
  return amounts.map((amount, index) => {
    if (index === amounts.length - 1) return roundMoney(totalDiscount - allocated);
    const share = subtotal > 0 ? roundMoney(totalDiscount * amount / subtotal) : 0;
    const lineDiscount = Math.min(share, Math.max(0, totalDiscount - allocated));
    allocated = roundMoney(allocated + lineDiscount);
    return lineDiscount;
  });
}
