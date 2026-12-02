/** Shared aliases for native goal dispatch and historical reply provenance. */
export function isGoalClearAction(action: string, nativeAliases: boolean): boolean {
  return /^(clear|off|reset)$/i.test(action) || nativeAliases && /^(stop|cancel|none)$/i.test(action);
}
