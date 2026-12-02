import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { CalculatorMarkup } from "./CalculatorMarkup.tsx";

const bundleUrl = new URL("index.html", import.meta.url);
const style = await readFile(new URL("calculator.css", import.meta.url), "utf8");
const markup = renderToStaticMarkup(createElement(CalculatorMarkup, {
  expressionId: "expression",
  statusId: "status",
}));
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("app.mjs", import.meta.url))],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  legalComments: "none",
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
});
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Calculator</title>
<style>
body { margin: 0; min-height: 100dvh; background: #f3f5f8; }
:root[data-theme="dark"] body { background: #0d1117; color-scheme: dark; }
${style.trimEnd()}
</style>
</head>
<body>
${markup}
<script>
${outputFiles[0].text.trimEnd()}
</script>
</body>
</html>
`;

if (process.argv.includes("--check")) {
  if (await readFile(bundleUrl, "utf8") !== html) throw new Error("Rebuild the calculator bundle");
  const manifest = JSON.parse(await readFile(new URL("manifest.json", import.meta.url), "utf8"));
  if (manifest.artifact.sha256 !== createHash("sha256").update(html).digest("hex")
    || manifest.artifact.sizeBytes !== Buffer.byteLength(html)) {
    throw new Error("Update the calculator manifest to match the reviewed bundle");
  }
} else {
  await writeFile(bundleUrl, html);
}
