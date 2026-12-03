import { ArrowLeft } from "lucide-react";
import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { useBackAction } from "./back-navigation.js";
import { useSettingsPageViewport } from "./SettingsPageHeader.js";
import "./network-manager.css";

export function NetworkPage({ title, close, closeLabel, busy = false, className = "", children }: {
  title: string; close: () => void; closeLabel: string; busy?: boolean; className?: string; children: ReactNode;
}) {
  const headingId = useId(), heading = useRef<HTMLHeadingElement>(null), page = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useSettingsPageViewport(scroll);
  useBackAction(page, () => { if (!busy) close(); });
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, [title]);
  return <section ref={page} aria-labelledby={headingId} className={`network-page ${className}`}>
    <header className="network-page-header">
      <button type="button" className="icon-button" aria-label={closeLabel} disabled={busy} onClick={close}><ArrowLeft size={20}/></button>
      <h2 id={headingId} ref={heading} tabIndex={-1}>{title}</h2>
    </header>
    <div ref={scroll} className="network-page-scroll"><div className="network-page-content">{children}</div></div>
  </section>;
}
