import type { ComponentPropsWithoutRef } from "react";
import { t } from "./i18n.js";
import { NEW_BOT_ENGINE_LABELS } from "./new-bot-hints.js";

export function engineName(engine: string) {
  return Object.hasOwn(NEW_BOT_ENGINE_LABELS, engine) ? NEW_BOT_ENGINE_LABELS[engine as keyof typeof NEW_BOT_ENGINE_LABELS] : engine;
}

export function EnginePicker({ label, engines, ...select }: ComponentPropsWithoutRef<"select"> & { label: string; engines: readonly { id: string; available?: boolean }[] }) {
  return <label>{label}<select aria-label={label} {...select}>{engines.map(({ id, available }) => <option key={id} value={id} disabled={available === false}>{engineName(id)}{available === false ? t("（未检测到 CLI）") : ""}</option>)}</select></label>;
}
