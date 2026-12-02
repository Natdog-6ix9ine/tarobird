import type { ReferenceTable } from "../../client/electron/currency-rates.mjs";

export function bindConverter(
  root: HTMLElement,
  options: {
    locale: string;
    refreshTable?(): Promise<ReferenceTable>;
    readCache?(): Promise<unknown>;
    writeCache?(table: ReferenceTable): Promise<void>;
    writeResult?(text: string): Promise<boolean>;
  },
): { setLocale(locale: string): string; dispose(): void };
