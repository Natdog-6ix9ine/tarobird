import { useLayoutEffect, useRef, useState, type RefObject } from "react";

const measuredStyles = ["fontFamily", "fontSize", "fontStyle", "fontWeight", "fontStretch", "fontVariant", "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textIndent", "tabSize", "whiteSpace", "wordBreak", "overflowWrap", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;

function observeComposer(node: HTMLTextAreaElement, phone: boolean, setExpanded: (value: boolean) => void) {
  const host = document.createElement("div");
  host.inert = true;
  host.style.cssText = "position:fixed;inset:0 auto auto 0;width:0;height:0;contain:strict;visibility:hidden;pointer-events:none";
  const shadow = host.attachShadow({ mode: "closed" });
  function createField() {
    const field = document.createElement("textarea");
    field.tabIndex = -1;
    field.style.cssText = "position:absolute;height:0;min-height:0;max-height:none;margin:0;border:0;box-sizing:border-box;overflow:hidden;resize:none";
    shadow.append(field);
    return field;
  }
  const field = createField(), compact = phone ? createField() : undefined;
  document.body.append(host);
  const composer = node.closest<HTMLElement>(".composer");
  const toolbar = composer?.querySelector<HTMLElement>(".composer-toolbar");
  let width = 0, line = 0, padding = 0, border = 0, borderBox = false, frame = 0;

  function measure() {
    if (!width) return;
    field.value = node.value || node.placeholder;
    if (compact && node.value) compact.value = node.value;
    const height = Math.min(Math.max(field.scrollHeight + border, 44), line * 6 + padding + border);
    const multiline = !!compact && !!node.value && (node.value.includes("\n") || compact.scrollHeight > line + padding + 1);
    const value = `${borderBox ? height : height - padding - border}px`;
    if (node.style.height !== value) node.style.height = value;
    setExpanded(multiline);
  }

  function refresh() {
    width = node.clientWidth;
    if (!width) return;
    const style = getComputedStyle(node);
    line = parseFloat(style.lineHeight) || 24;
    padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    borderBox = style.boxSizing === "border-box";
    const typography = Object.fromEntries(measuredStyles.map(property => [property, style[property]]));
    let compactWidth = width;
    if (compact && composer && toolbar) {
      const controls = [...toolbar.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.offsetWidth > 0 && getComputedStyle(child).flexGrow === "0");
      const gap = parseFloat(getComputedStyle(toolbar).columnGap) || 0;
      const actionsWidth = controls.reduce((sum, child) => sum + child.offsetWidth, 0) + Math.max(0, controls.length - 1) * gap;
      compactWidth = Math.max(1, composer.clientWidth - actionsWidth);
    }
    for (const probe of compact ? [field, compact] : [field]) {
      Object.assign(probe.style, typography);
      probe.style.width = `${probe === field ? width : compactWidth}px`;
      probe.wrap = node.wrap;
    }
    measure();
  }
  const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(refresh); };
  const observer = new ResizeObserver(entries => {
    if (entries.some(entry => entry.target !== node) || node.clientWidth !== width) schedule();
  });
  observer.observe(node);
  if (compact && toolbar) observer.observe(toolbar);
  document.fonts?.addEventListener("loadingdone", schedule);
  window.addEventListener("resize", schedule);
  return { node, phone, measure, refresh, schedule, dispose() {
    observer.disconnect(); cancelAnimationFrame(frame);
    document.fonts?.removeEventListener("loadingdone", schedule);
    window.removeEventListener("resize", schedule);
    host.remove();
  } };
}

export function useComposerSize(ref: RefObject<HTMLTextAreaElement | null>, draft: string, conversation: string, phone: boolean, details: boolean, appearance: string, active: boolean) {
  const [expanded, setExpanded] = useState(false);
  const observed = useRef<ReturnType<typeof observeComposer> | undefined>(undefined);
  const previous = useRef<{ draft: string; layout: string } | undefined>(undefined);
  useLayoutEffect(() => {
    const node = ref.current, layout = `${conversation}\u0000${details}\u0000${appearance}\u0000${active}\u0000${expanded}`;
    if (observed.current && (observed.current.node !== node || observed.current.phone !== phone)) {
      observed.current.dispose(); observed.current = undefined;
    }
    if (!node) return;
    if (!observed.current || previous.current?.layout !== layout) {
      observed.current ??= observeComposer(node, phone, setExpanded);
      observed.current.refresh();
      observed.current.schedule();
    } else if (previous.current.draft !== draft) observed.current.measure();
    previous.current = { draft, layout };
  });
  useLayoutEffect(() => () => { observed.current?.dispose(); observed.current = undefined; }, []);
  return phone && expanded;
}
