const SAME_CURRENCY = { numerator: 1n, denominator: 1n };

export function parseAmount(text, decimalSeparator = ".") {
  const normalized = text.trim().replace(decimalSeparator, ".");
  return parseDecimal(normalized, 15, 8);
}

export function parseManualRate(text, decimalSeparator = ".") {
  const normalized = text.trim().replace(decimalSeparator, ".");
  const rate = parseDecimal(normalized, 12, 12);
  return rate?.numerator > 0n ? rate : undefined;
}

function parseDecimal(text, integerDigits, fractionDigits) {
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) return undefined;
  const whole = match[1];
  const fraction = match[2] ?? "";
  if ((!whole.length && !fraction.length) || whole.length > integerDigits || fraction.length > fractionDigits) return undefined;
  return { numerator: BigInt(whole + fraction), denominator: 10n ** BigInt(fraction.length) };
}

export function referenceRatio(table, from, to) {
  if (from === to) return SAME_CURRENCY;
  const base = table.rates[from] && parseManualRate(table.rates[from]);
  const quote = table.rates[to] && parseManualRate(table.rates[to]);
  if (!base || !quote) return undefined;
  return { numerator: quote.numerator * base.denominator, denominator: quote.denominator * base.numerator };
}

export function invertRatio({ numerator, denominator }) {
  return { numerator: denominator, denominator: numerator };
}

export function convertAmount(amount, rate, places) {
  return fixedDecimal(amount.numerator * rate.numerator, amount.denominator * rate.denominator, places);
}

export function formatRatio(rate, places = 12) {
  return fixedDecimal(rate.numerator, rate.denominator, places).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
}

function fixedDecimal(numerator, denominator, places) {
  const scale = 10n ** BigInt(places);
  const scaled = (2n * numerator * scale + denominator) / (2n * denominator);
  if (places === 0) return String(scaled);
  return String(scaled / scale) + "." + String(scaled % scale).padStart(places, "0");
}
