import type { PluginListenerHandle } from "@capacitor/core";
import type { WatchCommand } from "./apple-watch-contract.js";
export type WatchReceiptState = "phoneAccepted" | "delivered" | "rejected";
export type WatchReceipt = { id: string; scope: string; state: WatchReceiptState };
export type WatchPhoneStatus = { supported: boolean; activated?: boolean; paired?: boolean; installed?: boolean; reachable?: boolean; lastWatchContactAt?: number };
export type WatchNative = {
  addListener(event: "command", listener: (event: { json: string; token: string }) => void | Promise<void>): Promise<PluginListenerHandle>;
  status(): Promise<WatchPhoneStatus>;
  publish(value: { json: string }): Promise<void>;
  complete(value: { id: string; token: string; json?: string }): Promise<void>;
  acknowledge(value: { json: string }): Promise<void>;
  disable(): Promise<void>;
  suspend(): Promise<void>;
};
export type WatchQuestion = { id: string; conversationId: string; messageId: string; messageVersion?: number; actionId: string; questions: unknown[]; phoneOnlyReason?: string };
export type WatchSnapshot = {
  version: number; scope: string; revision: number; generatedAt: number; enabled: boolean; hostOnline: boolean; demo: boolean; hostName: string;
  conversations: { id: string; title: string; botName: string; canSend: boolean; [key: string]: unknown }[];
  questions: WatchQuestion[]; receipts: WatchReceipt[];
};
export type WatchBridge = { sync(): Promise<void>; acknowledge(id: string, scope: string, delivered: boolean): Promise<void>; dispose(options?: { revoke?: boolean }): Promise<void> };
export type WatchBridgeOptions = {
  native: WatchNative; getScope(): string | undefined; getSnapshot(): Promise<WatchSnapshot>;
  sendFrame(frame: unknown, scope: string, command: WatchCommand): Promise<void>;
  openConversation(id: string, scope: string): Promise<void>;
  markConversationRead?(id: string, seq: number, scope: string): Promise<void>;
  recoverCommand?(command: WatchCommand, scope: string): Promise<WatchReceiptState | undefined>;
  now?: () => number;
};
