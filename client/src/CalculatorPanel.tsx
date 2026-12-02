import { useId, useLayoutEffect, useRef } from "react";
import { CalculatorMarkup } from "../../integrations/calculator/CalculatorMarkup.js";
import { bindCalculator } from "../../integrations/calculator/controller.mjs";
import { writeClipboardText } from "./clipboard-write.js";
import { useLocale } from "./i18n.js";
import { createPluginSensitiveActionGate } from "./plugin-sensitive-action.js";
import "../../integrations/calculator/calculator.css";

export function CalculatorPanel({ title, canCopy }: { title: string; canCopy: boolean }) {
  const root = useRef<HTMLElement>(null);
  const controller = useRef<ReturnType<typeof bindCalculator> | null>(null);
  const locale = useLocale();
  const expressionId = useId();
  const statusId = useId();

  useLayoutEffect(() => {
    const panel = root.current;
    if (!panel) return;
    const gate = createPluginSensitiveActionGate();
    let sequence = 0;
    let active = true;
    const instance = bindCalculator(panel, {
      locale: panel.lang,
      writeResult(text) {
        if (!canCopy) return Promise.resolve(false);
        return gate.run(title, { id: "calculator_" + ++sequence, kind: "clipboard", text }, async () => {
          await writeClipboardText(text);
          return true;
        }, () => active && panel.isConnected);
      },
    });
    controller.current = instance;
    return () => {
      active = false;
      controller.current = null;
      instance.dispose();
      gate.cancel();
    };
  }, [canCopy, title]);

  useLayoutEffect(() => {
    controller.current?.setLocale(locale);
  }, [locale, canCopy, title]);

  return <CalculatorMarkup panelRef={root} expressionId={expressionId} statusId={statusId} locale={locale}/>;
}
