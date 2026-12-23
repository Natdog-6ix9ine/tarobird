/** Owner-facing approvals and questions wait indefinitely without automatic expiry. */
export const CORE_APPROVAL_TIMEOUT_MS: number | null = null;
/** Claude permission MCP bridge waits without a fetch deadline, using periodic HTTP chunk heartbeats. */
export const APPROVAL_BRIDGE_FETCH_TIMEOUT_MS: number | null = null;
export const APPROVAL_BRIDGE_HEARTBEAT_MS = 15_000;
