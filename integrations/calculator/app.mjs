import { bindCalculator } from "./controller.mjs";

const root = document.querySelector("[data-calculator]");
const calculator = bindCalculator(root, {
  locale: navigator.language,
  keyboardTarget: document,
  async writeResult(text) {
    await navigator.clipboard.writeText(text);
    return true;
  },
});
document.title = calculator.setLocale(navigator.language);
document.documentElement.lang = root.lang;

const dark = matchMedia("(prefers-color-scheme: dark)");
function updateTheme() {
  document.documentElement.dataset.theme = dark.matches ? "dark" : "light";
}
dark.addEventListener("change", updateTheme);
updateTheme();
