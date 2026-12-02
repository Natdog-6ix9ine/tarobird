export type ReferenceTable = { date: string; rates: Record<string, string> };
export const FX_RATE_DOMAIN: string;
export const FX_CURRENCIES: readonly string[];
export function normalizeReferenceTable(value: unknown): ReferenceTable;
export function parseReferenceRows(value: unknown): ReferenceTable;
export function fetchReferenceTable(send?: typeof fetch): Promise<ReferenceTable>;
