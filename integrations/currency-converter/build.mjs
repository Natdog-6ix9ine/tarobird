import { createElement } from "react";
import { FX_RATE_DOMAIN } from "../../client/electron/currency-rates.mjs";
import { buildPluginHtml } from "../build-plugin-html.mjs";
import { CurrencyConverterMarkup } from "./CurrencyConverterMarkup.tsx";

await buildPluginHtml({
  directory: new URL(".", import.meta.url),
  title: "Currency Converter",
  stylesheet: "currency-converter.css",
  view: createElement(CurrencyConverterMarkup, { idPrefix: "currency" }),
  connectSource: "https://" + FX_RATE_DOMAIN,
});
