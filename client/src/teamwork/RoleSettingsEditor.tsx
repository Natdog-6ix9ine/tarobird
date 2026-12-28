import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import type { BotCatalog, CreateBotInput } from "../../../src/client-protocol/bots.js";
import type { ProjectRoleSettings } from "../../../src/client-protocol/project-role-settings.js";
import type { ProjectPost } from "../../../src/client-protocol/project-roles.js";
import { projectRoleAllowsEngine } from "../../../src/client-protocol/projects.js";
import { DeepSeekModelCatalogNotice } from "../DeepSeekModelCatalog.js";
import { engineName } from "../EnginePicker.js";
import { formatList, t } from "../i18n.js";
import { modelOptionLabel, selectedModelEffort, selectedModelOption, selectModel, selectModelEffort } from "../model-selection.js";
import { PiModelCatalogNotice } from "../PiModelSelect.js";
import type { HubConnection } from "../connection.js";
import { projectRoleTitle } from "./ProjectBots.js";
import { roleEngineUsable, roleModelsFor, useRoleCatalog } from "./role-settings-catalog.js";
import "./role-settings.css";

export type RoleSettingsEditorProps = {
  connection: HubConnection;
  /** The posts the value is for; an engine one of them cannot use is disabled with the reason. */
  posts: readonly ProjectPost[];
  /** Named in that reason instead of the posts. */
  postsLabel?: string;
  value: ProjectRoleSettings | undefined;
  /** undefined while nothing valid is chosen. */
  onChange: (value: ProjectRoleSettings | undefined) => void;
  disabled?: boolean;
};

type RawSelection = {
  engine: CreateBotInput["engine"] | "";
  model: string;
  effort: ProjectRoleSettings["effort"];
};

const EMPTY: RawSelection = { engine: "", model: "", effort: "" };

function fromValue(value: ProjectRoleSettings | undefined): RawSelection {
  return value ? { engine: value.engine, model: value.model, effort: value.effort } : EMPTY;
}

function sameSettings(a: ProjectRoleSettings | undefined, b: ProjectRoleSettings | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.engine === b.engine && a.model === b.model && a.effort === b.effort;
}

function settingsKey(value: ProjectRoleSettings): string {
  return `${value.engine}\u0000${value.model}\u0000${value.effort}`;
}

export function RoleSettingsEditor({ connection, posts, postsLabel, value, onChange, disabled }: RoleSettingsEditorProps) {
  const snapshot = useRoleCatalog(connection);
  const { status, catalog, retry } = snapshot;
  const [raw, setRaw] = useState<RawSelection>(() => fromValue(value));
  const lastSeen = useRef<ProjectRoleSettings | undefined>(value);
  const reported = useRef<ProjectRoleSettings | undefined>(value);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Accept an external change, but keep an unavailable stored model visible after we report it as invalid.
  useEffect(() => {
    if (sameSettings(value, lastSeen.current)) return;
    lastSeen.current = value;
    if (sameSettings(value, reported.current)) return;
    setRaw(fromValue(value));
    reported.current = value;
  }, [value]);

  const engines = catalog?.engines;
  const entry = engines?.find(item => item.id === raw.engine);
  const engineUsable = !!entry && roleEngineUsable(entry, posts);
  const models = status === "ready" ? roleModelsFor(engines, raw.engine) : [];
  const selected = selectedModelOption(models, raw.model);
  const effortChoices = selected?.variants ? selected.efforts : ["", ...(selected?.efforts ?? []).filter(level => level !== "")];
  const displayedEffort = selected ? selectedModelEffort(selected, { model: raw.model, effort: raw.effort }) : raw.effort;
  const effortSupported = displayedEffort === "" || effortChoices.includes(displayedEffort);
  const modelSupported = selected ? effortSupported : raw.model === "" && raw.effort === "";
  const valid = status === "ready" && !!entry && engineUsable && modelSupported;
  const nextValid: ProjectRoleSettings | undefined = valid && entry
    ? { engine: entry.id, model: raw.model, effort: displayedEffort as ProjectRoleSettings["effort"] }
    : undefined;
  const nextKey = nextValid ? settingsKey(nextValid) : "";

  useEffect(() => {
    if (status !== "ready") return;
    if (sameSettings(nextValid, reported.current)) return;
    reported.current = nextValid;
    onChangeRef.current(nextValid);
  }, [status, nextKey]);

  const forbiddenNamesFor = (engineId: string) => {
    const forbidden = [...new Set(posts.filter(post => !projectRoleAllowsEngine(post, engineId)))];
    return forbidden.length ? postsLabel ?? formatList(forbidden.map(projectRoleTitle)) : "";
  };
  const engineOptionLabel = (item: BotCatalog["engines"][number]) => {
    const name = engineName(item.id);
    const forbidden = forbiddenNamesFor(item.id);
    if (!item.available && forbidden) return t("{0}（未检测到 CLI，不能用于{1}）", name, forbidden);
    if (!item.available) return t("{0}（未检测到 CLI）", name);
    if (forbidden) return t("{0}（不能用于{1}）", name, forbidden);
    return name;
  };

  const changeEngine = (next: string) => {
    const engine = next as CreateBotInput["engine"];
    if (!engine) return;
    // A different engine starts again from its own defaults.
    setRaw({ engine, model: "", effort: "" });
  };
  const changeModel = (next: string) => {
    if (!raw.engine) return;
    const selection = selectModel(models, next, { model: raw.model, effort: raw.effort });
    setRaw({ engine: raw.engine, model: selection.model, effort: selection.effort });
  };
  const changeEffort = (next: string) => {
    if (!raw.engine) return;
    const effort = next as ProjectRoleSettings["effort"];
    if (selected?.variants) {
      const selection = selectModelEffort(selected, raw.model, effort);
      if (selection) setRaw({ engine: raw.engine, model: selection.model, effort: selection.effort });
      return;
    }
    if (effort === "") {
      setRaw({ engine: raw.engine, model: raw.model, effort: "" });
      return;
    }
    const selection = selectModelEffort(selected, raw.model, effort);
    if (selection) setRaw({ engine: raw.engine, model: selection.model, effort: selection.effort });
  };

  let catalogNotice: ReactNode = null;
  if (status === "ready" && entry) {
    if (entry.id === "deepseek" && entry.catalogStatus && entry.catalogStatus !== "ready") {
      catalogNotice = <DeepSeekModelCatalogNotice status={entry.catalogStatus}/>;
    } else if ((entry.id === "pi" || entry.id === "omp") && entry.catalogStatus && entry.catalogStatus !== "ready") {
      catalogNotice = <PiModelCatalogNotice status={entry.catalogStatus} engine={entry.id}/>;
    } else if (entry.models.every(model => !model.id)) {
      catalogNotice = <p className="role-settings-notice" role="status">{t("未读取到 {0} 的可用模型，可使用引擎默认。", engineName(entry.id))}</p>;
    }
  }

  const engineDisabled = !!disabled || status !== "ready";
  const modelDisabled = engineDisabled || !entry || !engineUsable;
  const effortDisabled = modelDisabled || (!selected && raw.model !== "");
  const invalid = status === "ready" && !!raw.engine && !valid ? true : undefined;

  return <div className={`role-settings${disabled ? " is-disabled" : ""}`}>
    {status === "loading" && <p role="status" className="role-settings-status">
      <LoaderCircle className="spin" size={14} aria-hidden="true"/>{t("正在读取可用引擎…")}
    </p>}
    {status === "failed" && <p role="alert" className="role-settings-alert">
      {t("暂时无法读取可用引擎，请重试。")}{" "}
      <button type="button" className="role-settings-retry" disabled={disabled} onClick={retry}>{t("重试")}</button>
    </p>}
    <div className="role-settings-fields">
      <label>{t("引擎")}
        <select aria-label={t("引擎")} value={raw.engine} disabled={engineDisabled} aria-invalid={invalid} onChange={event => changeEngine(event.target.value)}>
          {!raw.engine && <option value="" disabled>{t("选择引擎")}</option>}
          {engines?.map(item => {
            const forbidden = forbiddenNamesFor(item.id);
            const unavailable = !item.available;
            return <option key={item.id} value={item.id} disabled={unavailable || !!forbidden}>
              {engineOptionLabel(item)}
            </option>;
          })}
          {raw.engine && !entry && <option value={raw.engine} disabled={status === "ready" && !!catalog}>
            {status === "ready" && catalog ? `${engineName(raw.engine)}${t("（已不可用）")}` : engineName(raw.engine)}
          </option>}
        </select>
      </label>
      <label>{t("模型")}
        <select aria-label={t("模型")} value={selected ? selected.id : raw.model} disabled={modelDisabled} aria-invalid={invalid} onChange={event => changeModel(event.target.value)}>
          {!raw.engine ? <option value={raw.model} disabled>{raw.model || t("选择模型")}</option>
            : selected ? models.map(choice => <option key={choice.id} value={choice.id}>
              {modelOptionLabel(choice, t("引擎默认"))}
            </option>)
            : <>
              <option value={raw.model} disabled={status === "ready"}>
                {raw.model ? `${raw.model}${status === "ready" ? t("（已不可用）") : ""}` : t("引擎默认")}
              </option>
              {models.map(choice => <option key={choice.id} value={choice.id}>
                {modelOptionLabel(choice, t("引擎默认"))}
              </option>)}
            </>}
        </select>
      </label>
      <label>{t("思考强度")}
        <select aria-label={t("思考强度")} value={displayedEffort} disabled={effortDisabled} aria-invalid={invalid} onChange={event => changeEffort(event.target.value)}>
          {!effortChoices.includes(displayedEffort) && <option value={displayedEffort} disabled>
            {displayedEffort || t("引擎默认")} · {t("当前模型不支持")}
          </option>}
          {effortChoices.map(level => <option key={level} value={level}>{level || t("引擎默认")}</option>)}
        </select>
      </label>
    </div>
    {catalogNotice}
  </div>;
}
