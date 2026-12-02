import { eventHistoryPolicySchema } from "./event-history.js";
import { relayTunnelsSchema } from "../relay/tunnels.js";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { pushConfigSchema } from "./push/providers.js";
import { relayTunnelSchema } from "../relay/config.js";
import { tlsFilesSchema } from "./tls.js";
import { routeMonitorSchema } from "./route-monitor.js";
import { JsonStore } from "../state/json-store.js";
import { fileSizeSchema, MAX_FILE_BYTES } from "../client-protocol/index.js";
import { routeSchema } from "../client-protocol/routes.js";
import { isLoopbackOrUnspecified } from "../client-protocol/loopback-address.js";

const managedPublicRoute = routeSchema.refine(route => {
  const url = new URL(route.url);
  return route.name === "VPS" && url.protocol === "https:" && !url.port && !isLoopbackOrUnspecified(url.hostname);
}, "Expected a managed HTTPS relay");
export const managedRelayProfileSchema = z.strictObject({
  configFile: z.string().refine(file => path.isAbsolute(file)), apiOrigin: z.url(), hostId: z.uuid(),
});
export const managedRelayOwnerSchema = z.strictObject({ hostId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) });
export const hubConfigSchema = z.object({ managedRelayOwner: managedRelayOwnerSchema.optional(), managedRelayPublicRoutes: z.array(managedPublicRoute).min(1).max(2).optional(), managedRelayProfile: managedRelayProfileSchema.optional(), eventHistory: eventHistoryPolicySchema.optional(), maxFileBytes: fileSizeSchema.default(MAX_FILE_BYTES), host: z.string().default("127.0.0.1"), exposure: z.enum(["private", "public"]).default("private"), port: z.number().int().min(1).max(65535).default(8788), origins: z.array(z.string().url()).default([]), tls: tlsFilesSchema.optional(), instancePort: z.number().int().min(1).max(65535).default(8789), edgePort: z.number().int().min(1).max(65535).optional(), tlsListeners: z.array(z.object({ host: z.string(), exposure: z.enum(["private", "public"]).default("private"), port: z.number().int().min(1).max(65535), tls: tlsFilesSchema }).strict()).default([]), push: pushConfigSchema.optional(), routeMonitor: routeMonitorSchema.optional(), relay: relayTunnelSchema.optional(), relays: relayTunnelsSchema.optional(), clientDir: z.string().optional(), gdocs: z.object({ clientFile: z.string().min(1) }).optional() }).refine((config) => config.exposure !== "public" || !!config.tls, "Public Hub listeners require TLS").refine((config) => !(config.relay && config.relays), "Use relays or legacy relay, not both");
export type HubConfig = z.infer<typeof hubConfigSchema>;
export function defaultHubDirectory(): string { return path.join(os.homedir(), ".cctb", "hub"); }
export async function readHubConfig(directory: string): Promise<HubConfig> { return new JsonStore(path.join(directory, "config.json"), (value) => hubConfigSchema.parse(value)).read(hubConfigSchema.parse({})); }
