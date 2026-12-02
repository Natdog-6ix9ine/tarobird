import React, { type Ref } from "react";

type Props = { panelRef?: Ref<HTMLElement>; idPrefix: string; locale?: string };

function CurrencySelect({ id, part, label }: { id: string; part: "from" | "to"; label: string }) {
  return (
    <div className="fx-field">
      <label className="fx-field-label" htmlFor={id} data-i18n={part}>{label}</label>
      <div className="fx-select-wrap">
        <select id={id} className="fx-select" data-fx-part={part}/>
        <svg className="fx-select-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4.5 6.25 8 9.75l3.5-3.5"/>
        </svg>
      </div>
    </div>
  );
}

export function CurrencyConverterMarkup({ panelRef, idPrefix, locale = "en" }: Props) {
  const id = (part: string) => idPrefix + "-" + part;
  const describedBy = id("status");
  return (
    <div className="fx-page">
      <section className="fx-converter" ref={panelRef} data-fx-converter="" lang={locale}
        aria-label="Currency Converter" data-i18n-label="title">
        <section className="fx-convert-section" aria-label="Conversion inputs" data-i18n-label="inputs">
          <div className="fx-field">
            <label className="fx-field-label" htmlFor={id("amount")} data-i18n="amount">Amount</label>
            <input id={id("amount")} className="fx-input fx-amount-input" data-fx-part="amount"
              type="text" inputMode="decimal" enterKeyHint="done" defaultValue="1" maxLength={24}
              placeholder="Enter amount" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-describedby={describedBy}/>
          </div>
          <div className="fx-currency-pair" role="group" aria-label="Currency pair" data-i18n-label="pair">
            <CurrencySelect id={id("from")} part="from" label="From"/>
            <div className="fx-swap-row">
              <button type="button" className="fx-swap-btn" data-fx-part="swap"
                aria-label="Swap currencies" data-i18n-label="swap">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 13V3.25M2.75 5.5 5 3.25 7.25 5.5M11 3v9.75m-2.25-2.25L11 12.75l2.25-2.25"/>
                </svg>
                <span data-i18n="swapShort">Swap</span>
              </button>
            </div>
            <CurrencySelect id={id("to")} part="to" label="To"/>
          </div>
        </section>

        <section className="fx-display-panel" aria-label="Converted amount" data-i18n-label="result">
          <div className="fx-display-header">
            <span className="fx-result-label" data-i18n="result">Converted amount</span>
            <button type="button" className="fx-action-btn fx-copy-btn" data-fx-part="copy" disabled>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/>
                <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/>
              </svg>
              <span data-i18n="copy">Copy</span>
            </button>
          </div>
          <output className="fx-result-value" data-fx-part="result" aria-live="polite" aria-atomic="true"
            htmlFor={["amount", "from", "to", "manual-rate"].map(id).join(" ")}>—</output>
          <p className="fx-rate-value" data-fx-part="rate"/>
          <p id={describedBy} className="fx-status" data-fx-part="status" role="status" aria-atomic="true"/>
        </section>

        <section className="fx-rate-panel" aria-label="Rate source" data-i18n-label="rateSource">
          <div className="fx-mode-switch" role="group" aria-label="Exchange rate mode" data-i18n-label="mode">
            <button type="button" className="fx-mode-btn" data-fx-part="reference-mode" aria-pressed="true">
              <span data-i18n="reference">Reference rate</span>
            </button>
            <button type="button" className="fx-mode-btn" data-fx-part="manual-mode" aria-pressed="false">
              <span data-i18n="manual">Manual rate</span>
            </button>
          </div>
          <div className="fx-manual-fields" data-fx-part="manual-fields" hidden>
            <label className="fx-field-label" htmlFor={id("manual-rate")} data-i18n="manualRate">Manual exchange rate</label>
            <input id={id("manual-rate")} className="fx-input fx-manual-input" data-fx-part="manual-rate"
              type="text" inputMode="decimal" enterKeyHint="done" maxLength={25}
              placeholder="Enter a rate" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              aria-describedby={id("manual-unit") + " " + describedBy}/>
            <p id={id("manual-unit")} className="fx-manual-unit" data-fx-part="manual-unit"/>
          </div>
          <div className="fx-source-row">
            <p className="fx-as-of" data-fx-part="as-of"/>
            <button type="button" className="fx-action-btn fx-refresh-btn" data-fx-part="refresh">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.25-3.5m0-2.5v2.5h-2.5"/>
              </svg>
              <span data-i18n="refresh">Refresh</span>
            </button>
          </div>
        </section>
      </section>
    </div>
  );
}
