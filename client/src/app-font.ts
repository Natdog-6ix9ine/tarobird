export const appFonts = ["ubuntu", "system", "inter", "wenkai"] as const;
export type AppFont = typeof appFonts[number];

export function normalizeAppFont(value: unknown): AppFont {
  return appFonts.find(font => font === value) ?? "ubuntu";
}

const stylesheets = {
  wenkai: () => import("@hanzi.pro/webfonts-lxgw-wenkai/swap/400.css"),
  noto: () => import("@fontsource-variable/noto-sans-sc/wght.css"),
};

export function loadAppFont(font: AppFont): void {
  if (font === "system") return;
  void stylesheets[font === "wenkai" ? "wenkai" : "noto"]().catch(() => undefined);
}
