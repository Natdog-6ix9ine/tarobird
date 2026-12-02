import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchReferenceTable, normalizeReferenceTable, parseReferenceRows } from "../currency-rates.mjs";
import { DesktopServices } from "../desktop-services.mjs";
import { DESKTOP_COMMANDS } from "../contract.mjs";

const day = "2025-01-03";
const rows = [
  { date: day, base: "EUR", quote: "USD", rate: 1.25 },
  { date: day, base: "EUR", quote: "CNY", rate: 7.5 },
  { date: "2025-01-02", base: "EUR", quote: "JPY", rate: 155 },
];

test("the refresh reads one fixed endpoint without sending user data", async () => {
  const rates = await fetchReferenceTable(async (url, options) => {
    assert.equal(url, "https://api.frankfurter.dev/v2/rates?base=EUR&providers=ECB");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.body, undefined);
    return Response.json(rows);
  });
  assert.deepEqual(rates, { date: day, rates: { EUR: "1", USD: "1.25", CNY: "7.5" } });
});

test("rejects bad tables and never mixes observations from different days", () => {
  assert.throws(() => parseReferenceRows([...rows, rows[0]]), /fx_rates_invalid/);
  assert.throws(() => parseReferenceRows([rows[0], { ...rows[1], date: "2025-01-02" }]), /fx_rates_invalid/);
  assert.throws(() => parseReferenceRows([{ ...rows[0], rate: 0 }, rows[1]]), /fx_rates_invalid/);
  assert.throws(() => normalizeReferenceTable({ date: "2025-02-30", rates: { USD: "1", CNY: "7" } }), /fx_rates_invalid/);
});

test("rejects oversized, redirected, or unexpected response types", async () => {
  await assert.rejects(fetchReferenceTable(async () => new Response("bad")), /fx_rates_response_rejected/);
  await assert.rejects(fetchReferenceTable(async () => new Response("x".repeat(25 * 1024), {
    headers: { "content-type": "application/json" },
  })), /fx_rates_response_rejected/);
  await assert.rejects(fetchReferenceTable(async () => Response.redirect("https://example.com/")), /fx_rates_response_rejected/);
});

test("the desktop command accepts no inputs, shares concurrent work, and retires the old document", async (context) => {
  const command = "desktop_fx_reference_rates";
  const service = Object.create(DesktopServices.prototype);
  assert.ok(DESKTOP_COMMANDS.includes(command));
  let finish;
  const send = context.mock.method(globalThis, "fetch", () => new Promise(resolve => { finish = resolve; }));
  await assert.rejects(service.request(command, { url: "https://example.com/" }, () => true));
  assert.equal(send.mock.callCount(), 0);
  let active = true;
  const first = service.request(command, {}, () => active);
  const second = service.request(command, {}, () => true);
  const retired = assert.rejects(first, /native_document_retired/);
  assert.equal(send.mock.callCount(), 1);
  active = false;
  finish(Response.json(rows));
  await retired;
  assert.equal((await second).rates.CNY, "7.5");
});
