import { calculate, MAX_EXPRESSION_LENGTH } from "./calculator.mjs";
import { messages } from "./messages.mjs";

const operatorKeys = new Set(["+", "-", "*", "/", "%"]);
const visualKeys = { "*": "×", "/": "÷", "-": "−" };

export function bindCalculator(root, { locale, writeResult, keyboardTarget = root }) {
  const abort = new AbortController();
  const listener = { signal: abort.signal };
  const expression = root.querySelector("[data-calculator-part=expression]");
  const result = root.querySelector("[data-calculator-part=result]");
  const status = root.querySelector("[data-calculator-part=status]");
  const copy = root.querySelector("[data-calculator-part=copy]");

  let language = "en";
  let feedback = "";
  let answer = null;
  let copying = false;
  let editVersion = 0;

  function render() {
    const invalid = feedback !== "" && feedback !== "copied" && feedback !== "copyFailed";
    result.textContent = answer ?? "—";
    copy.disabled = answer === null || copying;
    status.textContent = messages[language][feedback] ?? "";
    status.dataset.state = invalid ? "error" : feedback === "copied" ? "copied" : "normal";
    copy.dataset.state = feedback === "copied" ? "copied" : "normal";
    expression.setAttribute("aria-invalid", String(invalid));
  }

  function setLocale(locale) {
    const prefix = locale?.toLowerCase().split("-")[0];
    language = Object.hasOwn(messages, prefix) ? prefix : "en";
    root.lang = language === "zh" ? "zh-CN" : language;
    const translations = messages[language];
    for (const element of root.querySelectorAll("[data-i18n]")) {
      if (Object.hasOwn(translations, element.dataset.i18n)) {
        element.textContent = translations[element.dataset.i18n];
      }
    }
    for (const element of root.querySelectorAll("[data-i18n-label]")) {
      if (Object.hasOwn(translations, element.dataset.i18nLabel)) {
        element.setAttribute("aria-label", translations[element.dataset.i18nLabel]);
      }
    }
    expression.placeholder = translations.placeholder;
    render();
    return translations.title;
  }

  function onEdit() {
    editVersion++;
    answer = null;
    feedback = "";
    render();
  }

  function evaluate() {
    if (!expression.value.trim()) return;
    editVersion++;
    try {
      answer = calculate(expression.value);
      feedback = "";
    } catch (error) {
      answer = null;
      feedback = Object.hasOwn(messages.en, error?.code) ? error.code : "invalidExpression";
    }
    render();
  }

  function press(key) {
    if (key === "Enter") {
      evaluate();
      return;
    }
    if (key === "Escape") {
      expression.value = "";
      onEdit();
      return;
    }

    let start = expression.selectionStart;
    let end = expression.selectionEnd;
    if (key === "Backspace") {
      if (start === end) start = Math.max(start - 1, 0);
      if (start === end) return;
      expression.setRangeText("", start, end, "end");
    } else {
      if (answer !== null && start === end && end === expression.value.length) {
        expression.value = operatorKeys.has(key) ? answer : "";
        start = end = expression.value.length;
      }
      if (expression.value.length - (end - start) >= MAX_EXPRESSION_LENGTH) {
        feedback = "tooLong";
        render();
        return;
      }
      expression.setRangeText(visualKeys[key] ?? key, start, end, "end");
    }
    onEdit();
  }

  expression.maxLength = MAX_EXPRESSION_LENGTH;
  expression.addEventListener("input", onEdit, listener);
  expression.form?.addEventListener("submit", (event) => {
    event.preventDefault();
    evaluate();
  }, listener);

  for (const button of root.querySelectorAll("button[data-key]")) {
    button.addEventListener("pointerdown", (event) => {
      if (document.activeElement === expression && event.pointerType === "mouse") event.preventDefault();
    }, listener);
    button.addEventListener("click", () => press(button.dataset.key), listener);
  }

  keyboardTarget.addEventListener("keydown", (event) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    const editing = event.target === expression;
    const key = { "=": "Enter", "×": "*", "÷": "/", "−": "-" }[event.key] ?? event.key;
    if (key === "Enter" && !editing && event.target instanceof HTMLButtonElement && event.key === "Enter") return;
    const printableKey = /^[0-9.+*%/()-]$/.test(key);
    const chaining = editing && answer !== null && expression.selectionStart === expression.value.length
      && expression.selectionEnd === expression.value.length;
    if (key === "Enter" || key === "Escape" || (key === "Backspace" && !editing) || (printableKey && (!editing || chaining))) {
      event.preventDefault();
      event.stopPropagation();
      press(key);
    }
  }, listener);

  copy.addEventListener("click", async () => {
    if (answer === null || copying) return;
    const text = answer;
    const version = editVersion;
    copying = true;
    render();
    let copied = false;
    try {
      copied = await writeResult(text);
    } catch {
      // The user can still select the result if clipboard access fails.
    } finally {
      if (!abort.signal.aborted) {
        copying = false;
        if (editVersion === version) feedback = copied ? "copied" : "copyFailed";
        render();
      }
    }
  }, listener);

  setLocale(locale);
  return { setLocale, dispose: () => abort.abort() };
}
