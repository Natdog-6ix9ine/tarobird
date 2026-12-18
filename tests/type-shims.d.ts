// Ambient declarations for the few untyped assets/modules pulled in by root tsc
// (via client modules referenced from tests). Keep these targeted so tests that
// intentionally assert an untyped .mjs import via @ts-expect-error still fail
// compilation as expected.
declare module "*.css";
declare module "*verify-host-launcher.mjs";
declare module "*integration-assets.mjs";
declare module "*design-document.mjs";
declare module "*xlsx.mjs";

// The optional infinite-canvas integration has its own build that provides
// axios; its overlay modules are type-checked here only because tests import
// them via the bundler-style extensionless paths. Provide the small surface
// used by overlay/provider.ts.
declare module "axios" {
  export interface AxiosRequestConfig {
    headers: { toJSON(): Record<string, unknown> };
    data?: BodyInit | null;
    url?: string;
    method?: string;
    signal?: AbortSignal;
    responseType?: string;
    validateStatus?: (status: number) => boolean;
  }
  export type AxiosAdapter = (config: AxiosRequestConfig) => Promise<unknown>;
  export class AxiosHeaders {
    constructor();
  }
  export class AxiosError extends Error {
    constructor(message?: string, code?: string, config?: unknown, request?: unknown, response?: unknown);
  }
}
