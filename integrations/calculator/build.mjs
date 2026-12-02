import { createElement } from "react";
import { buildPluginHtml } from "../build-plugin-html.mjs";
import { CalculatorMarkup } from "./CalculatorMarkup.tsx";

await buildPluginHtml({
  directory: new URL(".", import.meta.url),
  title: "Calculator",
  stylesheet: "calculator.css",
  view: createElement(CalculatorMarkup, { expressionId: "expression", statusId: "status" }),
});
