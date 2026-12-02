import { useId, useLayoutEffect, useRef } from "react";
import { FX_RATE_DOMAIN, fetchReferenceTable, type ReferenceTable } from "../electron/currency-rates.mjs";
import { CurrencyConverterMarkup } from "../../integrations/currency-converter/CurrencyConverterMarkup.js";
import { bindConverter } from "../../integrations/currency-converter/controller.mjs";
import { writeClipboardText } from "./clipboard-write.js";
import { invoke, isElectron } from "./desktop-bridge.js";
import { useLocale } from "./i18n.js";
import type { InstalledPluginRecord, PluginRegistry } from "./plugin-registry.js";
import { createPluginSensitiveActionGate } from "./plugin-sensitive-action.js";
import "../../integrations/currency-converter/currency-converter.css";

const cacheKey = "reference-table-v1";

export function CurrencyConverterPanel({ title, plugin, registry }: {
  title: string;
  plugin: InstalledPluginRecord;
  registry: PluginRegistry;
}) {
  const root = useRef<HTMLElement>(null);
  const controller = useRef<ReturnType<typeof bindConverter> | null>(null);
  const idPrefix = useId();
  const locale = useLocale();

  useLayoutEffect(() => {
    const panel = root.current;
    if (!panel) return;
    const scope = registry.getScopeId();
    const pluginId = plugin.manifest.id;
    const store = plugin.grantedCapabilities.includes("storage.device") ? registry.kvStore : undefined;
    const canRefresh = plugin.grantedCapabilities.includes("network.domains") && plugin.grantedDomains.includes(FX_RATE_DOMAIN);
    const canCopy = plugin.grantedCapabilities.includes("clipboard.write");
    const gate = createPluginSensitiveActionGate();
    let sequence = 0;
    let mounted = true;
    const active = () => mounted && registry.isActive(plugin);
    const instance = bindConverter(panel, {
      locale: panel.lang,
      refreshTable: canRefresh ? async () => {
        if (!active()) throw new Error("plugin_inactive");
        return isElectron() ? invoke<ReferenceTable>("desktop_fx_reference_rates") : fetchReferenceTable();
      } : undefined,
      readCache: store ? async () => {
        const value = await registry.runStorageOperation(plugin, () => store.get(scope, pluginId, cacheKey));
        return value === null ? null : JSON.parse(value);
      } : undefined,
      writeCache: store ? table => registry.runStorageOperation(plugin, () => store.set(scope, pluginId, cacheKey, JSON.stringify(table))) : undefined,
      writeResult: canCopy ? text => gate.run(title, { id: "fx_" + ++sequence, kind: "clipboard", text }, async () => {
        await writeClipboardText(text);
        return true;
      }, active) : undefined,
    });
    controller.current = instance;
    return () => {
      mounted = false;
      controller.current = null;
      instance.dispose();
      gate.cancel();
    };
  }, [plugin, registry, title]);

  useLayoutEffect(() => {
    controller.current?.setLocale(locale);
  }, [locale, plugin, registry, title]);

  return <CurrencyConverterMarkup panelRef={root} idPrefix={idPrefix} locale={locale}/>;
}
