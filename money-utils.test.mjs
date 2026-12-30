import test from "node:test";
import assert from "node:assert/strict";
import { allocateDiscount, calculateTotals } from "./money-utils.mjs";

test("calculateTotals caps amount and percentage discounts at the subtotal", () => {
  assert.deepEqual(calculateTotals(100, 150, "amount"), {
    subtotal: 100,
    discount: 100,
    total: 0
  });
  assert.deepEqual(calculateTotals(100, 125, "percent"), {
    subtotal: 100,
    discount: 100,
    total: 0
  });
});

test("allocateDiscount assigns rounding remainder to the final line", () => {
  const shares = allocateDiscount([10, 10, 10], 1);
  assert.deepEqual(shares, [0.33, 0.33, 0.34]);
  assert.equal(shares.reduce((sum, share) => sum + share, 0), 1);
});

test("money helpers treat non-finite user input as zero", () => {
  assert.deepEqual(calculateTotals(Infinity, NaN, "amount"), {
    subtotal: 0,
    discount: 0,
    total: 0
  });
  assert.deepEqual(allocateDiscount([10, Infinity], 1), [1, 0]);
});
