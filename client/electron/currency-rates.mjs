export const FX_RATE_DOMAIN = "api.frankfurter.dev";
const ENDPOINT = "https://" + FX_RATE_DOMAIN + "/v2/rates?base=EUR&providers=ECB";
const MAX_RESPONSE_BYTES = 24 * 1024;
export const FX_CURRENCIES = Object.freeze([
  "USD", "CNY", "EUR", "HKD", "JPY", "GBP", "SGD", "KRW", "AUD", "CAD",
  "BRL", "CHF", "CZK", "DKK", "HUF", "IDR", "ILS", "INR", "ISK", "MXN",
  "MYR", "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "THB", "TRY", "ZAR",
]);
const currencies = new Set(FX_CURRENCIES);

function isDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function normalizeReferenceTable(value) {
  if (!value || !isDay(value.date) || value.date > new Date().toISOString().slice(0, 10)
    || !value.rates || typeof value.rates !== "object" || Array.isArray(value.rates)) {
    throw new Error("fx_rates_invalid");
  }
  const rates = { EUR: "1" };
  for (const code of FX_CURRENCIES) {
    if (code === "EUR" || !Object.hasOwn(value.rates, code)) continue;
    const raw = value.rates[code];
    if (typeof raw !== "string" || !/^\d{1,12}(?:\.\d{1,12})?$/.test(raw) || Number(raw) <= 0) {
      throw new Error("fx_rates_invalid");
    }
    rates[code] = raw;
  }
  if (!rates.USD || !rates.CNY) throw new Error("fx_rates_invalid");
  return { date: value.date, rates };
}

export function parseReferenceRows(rows) {
  if (!Array.isArray(rows) || rows.length > 64) throw new Error("fx_rates_invalid");
  const byDate = new Map();
  for (const row of rows) {
    if (!row || row.base !== "EUR" || !currencies.has(row.quote) || row.quote === "EUR") continue;
    if (!isDay(row.date) || typeof row.rate !== "number" || !Number.isFinite(row.rate)) throw new Error("fx_rates_invalid");
    if (!byDate.has(row.date)) byDate.set(row.date, {});
    const rates = byDate.get(row.date);
    if (Object.hasOwn(rates, row.quote)) throw new Error("fx_rates_invalid");
    rates[row.quote] = String(row.rate);
  }
  // All cross rates use observations from one publication date.
  const date = [...byDate.keys()].sort().at(-1);
  return normalizeReferenceTable({ date, rates: byDate.get(date) });
}

export async function fetchReferenceTable(send = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await send(ENDPOINT, {
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { accept: "application/json" }, signal: controller.signal,
    });
    if (!response.ok || response.redirected || (response.url && response.url !== ENDPOINT)
      || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")
      || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
      throw new Error("fx_rates_response_rejected");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let total = 0;
    let body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("fx_rates_response_rejected");
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    return parseReferenceRows(JSON.parse(body));
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
