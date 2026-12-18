import { useLayoutEffect, useState } from "react";

export function useRunDisclosure(expanded: boolean) {
  const [keepContent, setKeepContent] = useState(expanded);
  useLayoutEffect(() => {
    if (expanded || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setKeepContent(expanded);
      return;
    }
    if (!keepContent) return;
    const timer = window.setTimeout(() => setKeepContent(false), 190);
    return () => clearTimeout(timer);
  }, [expanded, keepContent]);
  return expanded || keepContent;
}
