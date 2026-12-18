import type { Element, Nodes } from "hast";
import { highlightCode } from "./markdown-highlight.js";

export type HighlightToken = { end: number; className: string };
export type HighlightRequest = { language: string; sections: string[] };

self.onmessage = ({ data: { sections, language } }: MessageEvent<HighlightRequest>) => {
  const code: Element = { type: "element", tagName: "code", properties: { className: [`language-${language}`] }, children: [{ type: "text", value: sections.join("") }] };
  highlightCode({ type: "root", children: [{ type: "element", tagName: "pre", properties: {}, children: [code] }] });
  const tokens: HighlightToken[][] = sections.map(() => []);
  let index = 0, offset = 0;
  function visit(node: Nodes, className: string) {
    if (node.type === "element") {
      const classes = Array.isArray(node.properties.className) ? node.properties.className.join(" ") : "";
      for (const child of node.children) visit(child, classes || className);
    } else if (node.type === "text") {
      let remaining = node.value.length;
      while (remaining && index < sections.length) {
        const length = sections[index]!.length;
        const take = Math.min(remaining, length - offset);
        remaining -= take; offset += take;
        tokens[index]!.push({ end: offset, className });
        if (offset === length) { index++; offset = 0; }
      }
    }
  }
  for (const child of code.children) visit(child, "");
  self.postMessage(index === sections.length ? tokens : []);
};
