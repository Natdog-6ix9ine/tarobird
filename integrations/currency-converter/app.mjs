import { fetchReferenceTable } from "../../client/electron/currency-rates.mjs";
import { bindConverter } from "./controller.mjs";

const cacheKey = "tarobird.fx.public-reference.v1";
const root = document.querySelector("[data-fx-converter]");
const converter = bindConverter(root, {
  locale: navigator.language,
  refreshTable: fetchReferenceTable,
  readCache: () => JSON.parse(localStorage.getItem(cacheKey)),
  writeCache: (table) => localStorage.setItem(cacheKey, JSON.stringify(table)),
  async writeResult(text) {
    await navigator.clipboard.writeText(text);
    return true;
  },
});
document.title = converter.setLocale(navigator.language);
document.documentElement.lang = root.lang;

const dark = matchMedia("(prefers-color-scheme: dark)");
function updateTheme() {
  document.documentElement.dataset.theme = dark.matches ? "dark" : "light";
}
dark.addEventListener("change", updateTheme);
updateTheme();
