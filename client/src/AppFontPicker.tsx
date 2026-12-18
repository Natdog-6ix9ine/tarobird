import { useEffect, useId, useRef } from "react";
import { appFonts, loadAppFont, type AppFont } from "./app-font.js";
import { t } from "./i18n.js";
import "./app-font-picker.css";

export function AppFontPicker({ value, cli, onChange }: { value: AppFont; cli: boolean; onChange: (font: AppFont) => void }) {
  const picker = useRef<HTMLFieldSetElement>(null);
  const hintId = useId();
  const labels = { ubuntu: t("Ubuntu（默认）"), system: t("系统默认"), inter: t("Inter + 思源黑体"), wenkai: t("霞鹜文楷") };
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      appFonts.forEach(loadAppFont);
    });
    observer.observe(picker.current!);
    return () => observer.disconnect();
  }, []);

  return <fieldset ref={picker} className="app-font-picker" aria-describedby={cli ? hintId : undefined}>
    <legend>{t("字体")}</legend>
    {cli && <p id={hintId} className="settings-note muted">{t("终端 CLI 使用等宽字体。切换到其他配色后，将使用所选字体。")}</p>}
    <div className="app-font-options">
      {appFonts.map(font => <label key={font}>
        <input type="radio" name="app-font" value={font} checked={value === font} onChange={() => onChange(font)}/>
        <span className="app-font-card">
          <strong>{labels[font]}</strong>
          <span aria-hidden="true" style={{ fontFamily: `var(--font-${font})` }}>TaroBird 工作流 Workflow 0123</span>
        </span>
      </label>)}
    </div>
  </fieldset>;
}
