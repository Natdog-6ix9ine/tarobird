import React, { type Ref } from "react";

type CalculatorMarkupProps = {
  panelRef?: Ref<HTMLElement>;
  expressionId: string;
  statusId: string;
  locale?: string;
};

const keys = [
  { key: "Escape", className: "key-util key-clear key-span-2", label: "Clear", translation: "clear" },
  { key: "Backspace", className: "key-util key-span-2", label: "Backspace", translation: "backspace" },
  { key: "(", className: "key-fn", label: "Open parenthesis", translation: "openParenthesis" },
  { key: ")", className: "key-fn", label: "Close parenthesis", translation: "closeParenthesis" },
  { key: "%", className: "key-fn", label: "Percent", translation: "percent" },
  { key: "/", className: "key-op", text: "÷", label: "Divide", translation: "divide" },
  { key: "7" }, { key: "8" }, { key: "9" },
  { key: "*", className: "key-op", text: "×", label: "Multiply", translation: "multiply" },
  { key: "4" }, { key: "5" }, { key: "6" },
  { key: "-", className: "key-op", text: "−", label: "Subtract", translation: "subtract" },
  { key: "1" }, { key: "2" }, { key: "3" },
  { key: "+", className: "key-op", label: "Add", translation: "add" },
  { key: "0", className: "key-span-2" },
  { key: ".", label: "Decimal point", translation: "decimal" },
  { key: "Enter", className: "key-equals", text: "=", label: "Equals", translation: "equals" },
];

export function CalculatorMarkup({ panelRef, expressionId, statusId, locale = "en" }: CalculatorMarkupProps) {
  return (
    <div className="calculator-layout">
      <section className="calculator" ref={panelRef} lang={locale} data-calculator="" aria-label="Calculator" data-i18n-label="title">
        <div className="expression-field">
          <label className="field-label" htmlFor={expressionId} data-i18n="expression">Expression</label>
          <input id={expressionId} className="expression-input" data-calculator-part="expression" type="text"
            placeholder="e.g. (12 + 8) × 15%" aria-describedby={statusId} enterKeyHint="done"
            autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}/>
        </div>
        <section className="display-panel" aria-label="Result" data-i18n-label="result">
          <div className="display-header">
            <span className="result-label" data-i18n="result">Result</span>
            <button type="button" className="copy-btn" data-calculator-part="copy" disabled>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/>
                <path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/>
              </svg>
              <span data-i18n="copy">Copy</span>
            </button>
          </div>
          <output className="result-value" htmlFor={expressionId} data-calculator-part="result" aria-live="polite" aria-atomic="true">—</output>
          <p className="status" role="status" id={statusId} data-calculator-part="status" aria-atomic="true"/>
        </section>
        <div className="keypad" role="group" aria-label="Keypad" data-i18n-label="keypad">
          {keys.map(({ key, className, text, label, translation }) => (
            <button key={key} type="button" className={className ? "key " + className : "key"} data-key={key}
              aria-label={label} data-i18n-label={translation}>
              {key === "Backspace" ? (
                <>
                  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M7.5 4.5h8.25A1.75 1.75 0 0 1 17.5 6.25v7.5a1.75 1.75 0 0 1-1.75 1.75H7.5L2.75 10 7.5 4.5Z"/>
                    <path d="m10 8 4 4m0-4-4 4"/>
                  </svg>
                  <span data-i18n="backspace">Backspace</span>
                </>
              ) : key === "Escape" ? <span data-i18n="clear">Clear</span> : text ?? key}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
