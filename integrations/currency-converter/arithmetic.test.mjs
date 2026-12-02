import { test } from "node:test";
import assert from "node:assert/strict";
import { convertAmount, formatRatio, invertRatio, parseAmount, parseManualRate, referenceRatio } from "./arithmetic.mjs";

const table = { rates: { EUR: "1", USD: "1.25", CNY: "7.5", JPY: "150" } };

test("derives EUR cross rates and rounds only at the currency precision", () => {
  assert.equal(formatRatio(referenceRatio(table, "USD", "CNY")), "6");
  assert.equal(convertAmount(parseAmount("0.005"), referenceRatio(table, "EUR", "EUR"), 2), "0.01");
  assert.equal(convertAmount(parseAmount("1.005"), referenceRatio(table, "USD", "JPY"), 0), "121");
  assert.equal(convertAmount(parseAmount("999999999999999.99"), referenceRatio(table, "EUR", "EUR"), 2), "999999999999999.99");
  assert.equal(referenceRatio(table, "USD", "GBP"), undefined);
});

test("manual rate inversion keeps the exact reciprocal", () => {
  const rate = parseManualRate("3");
  assert.equal(formatRatio(invertRatio(rate)), "0.333333333333");
  assert.equal(convertAmount(parseAmount("3"), invertRatio(rate), 2), "1.00");
  assert.equal(parseManualRate("0"), undefined);
  assert.equal(parseAmount("-1"), undefined);
  assert.equal(parseAmount("1.001.2"), undefined);
});
