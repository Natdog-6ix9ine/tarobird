import { Fragment, useLayoutEffect, useRef, type RefObject } from "react";
import { explicitSkillTokens } from "../../src/runtime/explicit-skills.js";
import "./composer-skills.css";

const textStyles = ["fontFamily", "fontSize", "fontStyle", "fontWeight", "fontStretch", "fontVariant", "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textIndent", "tabSize", "whiteSpace", "wordBreak", "overflowWrap", "direction", "textAlign", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;

export function ComposerSkillHighlight({ input, text }: { input: RefObject<HTMLTextAreaElement | null>; text: string }) {
  const mirror = useRef<HTMLDivElement>(null);
  const tokens = explicitSkillTokens(text);
  useLayoutEffect(() => {
    const layer = mirror.current, field = input.current;
    if (!layer || !field) return;
    const syncScroll = () => { layer.scrollTop = field.scrollTop; layer.scrollLeft = field.scrollLeft; };
    const syncLayout = () => {
      const style = getComputedStyle(field);
      for (const property of textStyles) layer.style[property] = style[property];
      Object.assign(layer.style, { width: field.clientWidth + "px", height: field.clientHeight + "px" });
      syncScroll();
    };
    syncLayout();
    const observer = new ResizeObserver(syncLayout);
    observer.observe(field);
    field.addEventListener("scroll", syncScroll, { passive: true });
    return () => { observer.disconnect(); field.removeEventListener("scroll", syncScroll); };
  });
  if (!tokens.length) return null;
  return <div ref={mirror} className="composer-skill-highlight" aria-hidden="true">{tokens.map((token, index) => <Fragment key={token.start}>{text.slice(tokens[index - 1]?.end ?? 0, token.start)}<mark>{text.slice(token.start, token.end)}</mark></Fragment>)}{text.slice(tokens.at(-1)!.end)}{"\u200b"}</div>;
}
