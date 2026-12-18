import { useEffect, useMemo, useRef, useState } from "react";
import type { HighlightRequest, HighlightToken } from "./code-highlight.worker.js";

function codeSections(source: string) {
  const sections: string[] = [];
  let start = 0, lines = 0;
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") lines++;
    if (lines < 32 && index - start < 1535 || /[\uD800-\uDBFF]/.test(source[index]!)) continue;
    sections.push(source.slice(start, index + 1));
    start = index + 1; lines = 0;
  }
  if (start < source.length) sections.push(source.slice(start));
  return sections;
}

export function ProgressiveCode({ source, language }: { source: string; language: string }) {
  const ref = useRef<HTMLElement>(null);
  const request = useMemo(() => ({ language, sections: codeSections(source) }), [source, language]);
  const [paint, setPaint] = useState<{ request: HighlightRequest; visible: Map<number, HighlightToken[]> }>();
  useEffect(() => {
    const code = ref.current;
    if (!code || typeof IntersectionObserver === "undefined" || typeof Worker === "undefined") return;
    const nearby = new Set<number>();
    let worker: Worker | undefined, timer: number | undefined, tokens: HighlightToken[][] | undefined;
    let failures = 0, disposed = false;
    const stop = () => {
      window.clearTimeout(timer);
      if (!worker) return;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      worker = undefined;
    };
    const fail = () => { failures++; stop(); };
    const update = () => {
      if (disposed || !tokens || document.getSelection()?.containsNode(code, true)) return;
      document.removeEventListener("selectionchange", update);
      const visible = new Map<number, HighlightToken[]>();
      for (const index of nearby) if (tokens[index]) visible.set(index, tokens[index]);
      setPaint({ request, visible });
    };
    const paintNearby = () => {
      document.addEventListener("selectionchange", update);
      update();
    };
    const start = () => {
      if (disposed || !nearby.size || failures >= 2) return;
      try {
        worker = new Worker(new URL("./code-highlight.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<HighlightToken[][]>) => {
          tokens = event.data; stop(); paintNearby();
        };
        worker.onerror = worker.onmessageerror = fail;
        worker.postMessage(request);
        timer = window.setTimeout(fail, 15000);
      } catch { fail(); }
    };
    const observer = new IntersectionObserver(entries => {
      if (disposed || failures >= 2) return;
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.section);
        if (entry.isIntersecting) nearby.add(index); else nearby.delete(index);
      }
      if (tokens) paintNearby();
      else if (!nearby.size) stop();
      else if (!worker) { window.clearTimeout(timer); timer = window.setTimeout(start, 120); }
    }, { rootMargin: "200px", scrollMargin: "160px" });
    for (const section of code.children) observer.observe(section);
    return () => { disposed = true; observer.disconnect(); stop(); document.removeEventListener("selectionchange", update); };
  }, [request]);
  return <code className={`language-${language}`} ref={ref}>{request.sections.map((text, index) => {
    const tokens = paint?.request === request ? paint.visible.get(index) : undefined;
    return <span key={index} data-section={index}>{tokens?.map(({ end, className }, tokenIndex) => {
      const value = text.slice(tokens[tokenIndex - 1]?.end ?? 0, end);
      return className ? <span key={tokenIndex} className={className}>{value}</span> : value;
    }) ?? text}</span>;
  })}</code>;
}
