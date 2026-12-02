import { FX_CURRENCIES, normalizeReferenceTable } from "../../client/electron/currency-rates.mjs";
import { convertAmount, formatRatio, invertRatio, parseAmount, parseManualRate, referenceRatio } from "./arithmetic.mjs";
import { messages } from "./messages.mjs";
import snapshot from "./reference-snapshot.json";

const statusStates = {
  noRate: "error", noAmount: "error", unavailable: "error",
  failed: "warning", outdated: "warning", copyFailed: "warning",
  refreshing: "loading", copied: "success", refreshed: "success",
};

export function bindConverter(root, { locale, refreshTable, readCache, writeCache, writeResult }) {
  const abort = new AbortController();
  const listen = { signal: abort.signal };
  const part = (name) => root.querySelector('[data-fx-part="' + name + '"]');
  const [amount, from, to, swap, result, rate, asOf, refresh, copy, status] =
    ["amount", "from", "to", "swap", "result", "rate", "as-of", "refresh", "copy", "status"].map(part);
  const [referenceMode, manualMode, manualFields, manualRate, manualUnit] =
    ["reference-mode", "manual-mode", "manual-fields", "manual-rate", "manual-unit"].map(part);
  const date = document.createElement("time");
  let language = "en";
  let labels = messages.en;
  let decimalSeparator = ".";
  let table = normalizeReferenceTable(snapshot);
  let source = "snapshot";
  let manual = false;
  let customRatio;
  let refreshPending = false;
  let refreshingMessage = "";
  let copyPending = false;
  let copyMessage = "";
  let copyValue = "";
  let renderVersion = 0;

  function render() {
    const sameCurrency = from.value === to.value;
    const amountValue = parseAmount(amount.value, decimalSeparator);
    const amountInvalid = amount.value.trim() !== "" && !amountValue;
    const rateInvalid = manual && !sameCurrency && manualRate.value.trim() !== "" && !customRatio;
    const ratio = manual && !sameCurrency ? customRatio : referenceRatio(table, from.value, to.value);
    const formatter = new Intl.NumberFormat(language, { style: "currency", currency: to.value, currencyDisplay: "code" });

    if (amountValue && ratio) {
      const places = formatter.resolvedOptions().maximumFractionDigits;
      const converted = convertAmount(amountValue, ratio, places);
      result.textContent = formatter.format(converted);
      copyValue = converted + " " + to.value;
    } else {
      result.textContent = "—";
      copyValue = "";
    }

    rate.textContent = ratio ? "1 " + from.value + " = " + formatRatio(ratio).replace(".", decimalSeparator) + " " + to.value : "—";
    if (manual) {
      asOf.textContent = labels.manualSource;
    } else {
      date.dateTime = table.date;
      date.textContent = table.date;
      asOf.replaceChildren(labels[source] + " · ", date);
    }
    asOf.title = manual ? "" : "European Central Bank";
    asOf.dataset.state = manual ? "manual" : source;
    manualUnit.textContent = "1 " + from.value + " = … " + to.value;
    root.dataset.mode = manual ? "manual" : "reference";
    manualFields.hidden = !manual;
    manualRate.disabled = sameCurrency;
    referenceMode.setAttribute("aria-pressed", String(!manual));
    manualMode.setAttribute("aria-pressed", String(manual));
    amount.setAttribute("aria-invalid", String(amountInvalid));
    manualRate.setAttribute("aria-invalid", String(rateInvalid));
    refresh.disabled = manual || refreshPending || !refreshTable;
    refresh.setAttribute("aria-busy", String(refreshPending));
    refresh.title = refreshTable ? "" : labels.refreshDisabled;
    copy.disabled = !copyValue || copyPending || !writeResult;
    copy.dataset.state = copyMessage === "copied" ? "copied" : "normal";

    let notice = copyMessage || (!manual && refreshingMessage) || "";
    if (!notice && !ratio) notice = manual ? "manualRequired" : "unavailable";
    if (rateInvalid) notice = "noRate";
    if (amountInvalid) notice = "noAmount";
    status.textContent = labels[notice] ?? "";
    status.dataset.state = statusStates[notice] ?? "normal";
  }

  function setLocale(locale) {
    const prefix = locale?.toLowerCase().split("-")[0];
    language = Object.hasOwn(messages, prefix) ? prefix : "en";
    labels = messages[language];
    decimalSeparator = new Intl.NumberFormat(language).formatToParts(1.1).find(({ type }) => type === "decimal").value;
    root.lang = language === "zh" ? "zh-CN" : language;
    for (const node of root.querySelectorAll("[data-i18n]")) node.textContent = labels[node.dataset.i18n];
    for (const node of root.querySelectorAll("[data-i18n-label]")) node.setAttribute("aria-label", labels[node.dataset.i18nLabel]);
    amount.placeholder = labels.amountPlaceholder;
    manualRate.placeholder = labels.placeholder;
    const names = new Intl.DisplayNames([language], { type: "currency" });
    for (const [select, defaultCode] of [[from, "USD"], [to, "CNY"]]) {
      const selected = select.value || defaultCode;
      select.replaceChildren(...FX_CURRENCIES.map((code) => new Option(code + " · " + names.of(code), code)));
      select.value = selected;
    }
    render();
    return labels.title;
  }

  function update() {
    renderVersion++;
    copyMessage = "";
    render();
  }

  amount.addEventListener("input", update, listen);
  for (const select of [from, to]) select.addEventListener("change", () => {
    manualRate.value = "";
    customRatio = undefined;
    update();
  }, listen);
  manualRate.addEventListener("input", () => {
    customRatio = parseManualRate(manualRate.value, decimalSeparator);
    update();
  }, listen);
  swap.addEventListener("click", () => {
    [from.value, to.value] = [to.value, from.value];
    if (customRatio && from.value !== to.value) {
      customRatio = invertRatio(customRatio);
      manualRate.value = formatRatio(customRatio).replace(".", decimalSeparator);
    }
    update();
  }, listen);
  referenceMode.addEventListener("click", () => { manual = false; update(); }, listen);
  manualMode.addEventListener("click", () => { manual = true; update(); }, listen);
  refresh.addEventListener("click", async () => {
    if (refreshPending || manual || !refreshTable) return;
    refreshPending = true;
    refreshingMessage = "refreshing";
    update();
    try {
      const latest = normalizeReferenceTable(await refreshTable());
      if (abort.signal.aborted) return;
      if (latest.date < table.date) {
        refreshingMessage = "outdated";
      } else {
        table = latest;
        source = "online";
        refreshingMessage = "refreshed";
        if (writeCache) void Promise.resolve().then(() => writeCache(table)).catch(() => {});
      }
    } catch {
      refreshingMessage = "failed";
    } finally {
      refreshPending = false;
      if (!abort.signal.aborted) update();
    }
  }, listen);
  copy.addEventListener("click", async () => {
    if (!copyValue || copyPending || !writeResult) return;
    const version = renderVersion;
    copyPending = true;
    render();
    let copied = false;
    try {
      copied = await writeResult(copyValue);
    } catch {
      // The result stays selectable when clipboard access fails.
    } finally {
      if (!abort.signal.aborted) {
        copyPending = false;
        if (version === renderVersion) copyMessage = copied ? "copied" : "copyFailed";
        render();
      }
    }
  }, listen);

  setLocale(locale);
  if (readCache) void Promise.resolve().then(readCache).then((cached) => {
    if (!cached || abort.signal.aborted) return;
    const stored = normalizeReferenceTable(cached);
    if (stored.date > table.date || stored.date === table.date && source === "snapshot") {
      table = stored;
      source = "cached";
      update();
    }
  }).catch(() => {});
  return { setLocale, dispose: () => abort.abort() };
}
