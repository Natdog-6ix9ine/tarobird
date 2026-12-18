import { registerPlugin } from "@capacitor/core";
import { clientFrameSchema, type Conversation, type Message } from "../../src/client-protocol/index.js";
import { networkCanonical } from "../../src/client-protocol/private-network.js";
import type { HubConnection } from "./connection.js";
import type { RuntimeHost } from "./host-registry.js";
import { unreadFor } from "./conversation-inbox.js";
import { nativePlatform } from "./native.js";
import { newWatchPreferences, watchCommandSchema, watchConversationAllowed, watchIdentityOwner, watchOwner, watchPreferencesSchema, type WatchCommand, type WatchPreferences } from "./apple-watch-contract.js";
import { createWatchBridge } from "./apple-watch-vendor/watch-bridge.mjs";
import { projectWatchSnapshot } from "./apple-watch-vendor/project-snapshot.mjs";
import { projectWatchQuestions } from "./apple-watch-vendor/questions.mjs";
import type { WatchBridge, WatchNative, WatchPhoneStatus, WatchSnapshot } from "./apple-watch-wire.js";

export type WatchHost = { host: RuntimeHost; connection: HubConnection; open(conversationId: string): void };
export type WatchView = { available: boolean; loading: boolean; saving: boolean; authorized: boolean; enabled: boolean; selectedIds: string[]; hostName: string; choices: { id: string; title: string; botName: string }[]; status?: WatchPhoneStatus; error?: "unavailable" | "storage" | "sync"; syncedAt?: number };
type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const preferenceKey = "tarobird:apple-watch:v1", handoffKey = "tarobird:apple-watch-handoff:v1";
const initialView: WatchView = { available: false, loading: false, saving: false, authorized: false, enabled: false, selectedIds: [], hostName: "", choices: [] };

/** One native session for the currently selected phone Host. Hidden workspaces
 * never compete to publish another identity into the paired Watch. */
export class AppleWatchSession {
  private view: WatchView = initialView;
  private listeners = new Set<() => void>();
  private context?: WatchHost;
  private preferences?: WatchPreferences;
  private bridge?: WatchBridge;
  private unsubscribe?: () => void;
  private generation = 0;
  private transition: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private dirty = false;
  constructor(private native: WatchNative, private storage: PreferenceStorage, private foreground: () => boolean = () => document.visibilityState === "visible") {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.view;
  private update(patch: Partial<WatchView>) { this.view = { ...this.view, ...patch }; for (const listener of this.listeners) listener(); }
  private owner(context = this.context): string | undefined {
    const user = context?.connection.state.user?.id;
    if (!context || !user || !context.connection.identity.hubPublicKey) return;
    return watchOwner(context.connection.identity, user, context.host.registrationId, context.host.networkId, context.host.networkAuthority);
  }
  private scope(generation = this.generation): string | undefined {
    if (generation !== this.generation || !this.context || this.context.connection.isReadOnly || this.context.connection.cache.isClosed
      || !this.preferences?.enabled || this.preferences.owner !== this.owner()) return;
    return this.preferences.scope;
  }
  private authority(context: WatchHost): string {
    return JSON.stringify([this.owner(context), context.connection.isReadOnly, context.connection.cache.isClosed]);
  }
  setHost(context?: WatchHost, options: { preserveAuthorization?: boolean } = {}): Promise<void> {
    const generation = ++this.generation, previous = this.bridge;
    this.context = context; this.bridge = undefined; this.unsubscribe?.(); this.unsubscribe = undefined;
    clearTimeout(this.timer); this.timer = undefined;
    this.update({ loading: !!context, authorized: false, choices: [], hostName: context?.host.name ?? "", error: undefined, syncedAt: undefined });
    this.transition = this.transition.catch(() => undefined).then(async () => {
      if (previous) await previous.dispose({ revoke: false }); else await this.native.suspend();
      if (generation !== this.generation) return;
      if (!context) {
        if (!options.preserveAuthorization) await this.revoke();
        this.update({ loading: false, enabled: false, selectedIds: [] }); return;
      }
      let authority = this.authority(context);
      this.unsubscribe = context.connection.subscribe(() => {
        const next = this.authority(context);
        if (next !== authority) { authority = next; void this.setHost(context); }
        else this.requestSync();
      });
      const status = await this.native.status();
      if (generation !== this.generation) return;
      this.update({ available: status.supported, status });
      const owner = this.owner(context);
      if (!owner) {
        // Initial reconnect can precede user hydration. Preserve only the same
        // registered public identity; revoked access or another Host clears it.
        let sameIdentity = false;
        try {
          const raw = this.storage.getItem(preferenceKey);
          if (raw) {
            const saved = watchPreferencesSchema.parse(JSON.parse(raw));
            const parts = JSON.parse(saved.owner);
            sameIdentity = Array.isArray(parts) && parts[0] === watchIdentityOwner(context.connection.identity)
              && parts[2] === context.host.registrationId && parts[3] === (context.host.networkId ?? "")
              && parts[4] === (context.host.networkAuthority ?? "");
          }
        } catch { /* Malformed authorization is never inherited. */ }
        if (!sameIdentity || context.connection.isReadOnly || context.connection.cache.isClosed) await this.revoke();
        this.update({ loading: false, enabled: false, selectedIds: [] }); return;
      }
      let preferences: WatchPreferences;
      try {
        const raw = this.storage.getItem(preferenceKey);
        preferences = raw === null ? newWatchPreferences(owner) : watchPreferencesSchema.parse(JSON.parse(raw));
        if (preferences.owner !== owner || context.connection.isReadOnly || context.connection.cache.isClosed) {
          preferences = newWatchPreferences(owner);
          this.storage.setItem(preferenceKey, JSON.stringify(preferences));
          this.storage.removeItem(handoffKey);
        }
      } catch {
        this.preferences = undefined; await this.native.disable();
        this.update({ loading: false, enabled: false, selectedIds: [], error: "storage" }); return;
      }
      this.preferences = preferences;
      const authorized = !context.connection.isReadOnly && !context.connection.cache.isClosed;
      this.update({ authorized, enabled: authorized && preferences.enabled, selectedIds: preferences.selectedIds });
      if (!authorized || !preferences.enabled) await this.native.disable();
      await this.directory(context, generation);
      if (generation !== this.generation) return;
      if (preferences.enabled && authorized) {
        const bridge = await createWatchBridge({
          native: this.native, getScope: () => this.scope(generation), getSnapshot: () => this.project(context, generation),
          sendFrame: async (raw, scope, command) => {
            await this.assertConversation(context, generation, command.conversationId, scope);
            const frame = clientFrameSchema.parse(raw), parsed = watchCommandSchema.parse(command);
            if (parsed.kind === "answerQuestion" && (frame.type !== "interaction.submit" || frame.messageVersion === undefined)) {
              throw new Error("问题版本不可用，请在手机上刷新并回答。");
            }
            await context.connection.send(frame, undefined, { command: parsed, identity: context.connection.identity, userId: context.connection.state.user!.id });
          },
          recoverCommand: async (command, scope) => {
            const records = await context.connection.cache.watchDeliveries(scope, context.connection.identity, context.connection.state.user!.id);
            const saved = records.find(value => value.command.id === command.id);
            if (!saved) return;
            if (networkCanonical(saved.command) !== networkCanonical(watchCommandSchema.parse(command))) throw new Error("watch_command_immutable");
            return saved.state;
          },
          openConversation: async (id, scope) => {
            await this.assertConversation(context, generation, id, scope);
            if (this.foreground()) context.open(id);
            else this.storage.setItem(handoffKey, JSON.stringify({ id, scope, expiresAt: Date.now() + 15 * 60_000 }));
          },
          markConversationRead: async (id, seq, scope) => {
            await this.assertConversation(context, generation, id, scope);
            const activity = (await context.connection.cache.activity())[id];
            if (!activity || seq > activity.lastContentSeq || this.scope(generation) !== scope) throw new Error("watch_read_changed");
            await context.connection.send({ v: 1, type: "read.mark", conversationId: id, seq });
          },
        });
        if (generation !== this.generation) { await bridge.dispose({ revoke: false }); return; }
        this.bridge = bridge; await bridge.sync();
        if (generation === this.generation) this.update({ syncedAt: Date.now() });
      }
      if (generation === this.generation) { this.update({ loading: false }); await this.consumeHandoff(); }
    }).catch(() => { if (generation === this.generation) this.update({ loading: false, error: "unavailable" }); });
    return this.transition;
  }
  private async revoke(): Promise<void> {
    this.preferences = undefined;
    try { this.storage.removeItem(preferenceKey); this.storage.removeItem(handoffKey); }
    finally { await this.native.disable(); }
  }
  private async directory(context: WatchHost, generation: number): Promise<{ conversations: Conversation[]; botNames: Record<string, string> }> {
    const [all, savedBots] = await Promise.all([context.connection.cache.conversations(), context.connection.cache.botNames()]);
    const user = context.connection.state.user?.id ?? "";
    const conversations = all.filter(value => watchConversationAllowed(value, user));
    const botNames = Object.fromEntries([...savedBots, ...context.connection.state.bots].map(bot => [bot.id, bot.name]));
    if (generation === this.generation) this.update({ choices: conversations.map(value => ({ id: value.id, title: value.title, botName: botNames[value.botIds[0]!] ?? "TaroBird" })) });
    return { conversations, botNames };
  }
  private async assertConversation(context: WatchHost, generation: number, id: string, scope: string): Promise<void> {
    if (this.scope(generation) !== scope || !this.preferences?.selectedIds.includes(id)) throw new Error("watch_scope_changed");
    const conversation = await context.connection.cache.conversation(id);
    if (!conversation || !watchConversationAllowed(conversation, context.connection.state.user?.id ?? "") || this.scope(generation) !== scope) throw new Error("watch_conversation_unavailable");
  }
  private async project(context: WatchHost, generation: number): Promise<WatchSnapshot> {
    const scope = this.scope(generation); if (!scope || !this.preferences) throw new Error("watch_disabled");
    const { conversations, botNames } = await this.directory(context, generation);
    const selectedIds = this.preferences.selectedIds;
    const chosen = conversations.filter(value => selectedIds.includes(value.id));
    const [activity, queued, records, ...histories] = await Promise.all([
      context.connection.cache.activity(), context.connection.cache.outbox(),
      context.connection.cache.watchDeliveries(scope, context.connection.identity, context.connection.state.user!.id),
      ...chosen.map(value => context.connection.cache.messages(value.id)),
    ]);
    const messagesByConversation: Record<string, Message[]> = Object.fromEntries(chosen.map((value, index) => [value.id, histories[index] ?? []]));
    const questions = await projectWatchQuestions(Object.values(messagesByConversation).flat(), selectedIds, { pendingActions: queued.map(value => value.frame) });
    const projectedActivity = Object.fromEntries(chosen.map(value => {
      const a = activity[value.id], latest = messagesByConversation[value.id]?.at(-1);
      const working = Object.values(a?.workingReplies ?? {}).some(count => count > 0);
      return [value.id, { unread: unreadFor(a), readSeq: a?.lastContentSeq ?? 0, updatedAt: a?.at ?? value.createdAt, canSend: !context.connection.isReadOnly,
        state: working ? "working" : latest?.status === "error" ? "failed" : latest?.authorType === "bot" && latest.status === "complete" ? "complete" : "idle" }];
    }));
    if (this.scope(generation) !== scope) throw new Error("watch_scope_changed");
    const snapshot = projectWatchSnapshot({ scope, enabled: true, hostOnline: context.connection.state.status === "online", hostName: context.host.name,
      selectedIds, conversations: chosen, botNames, messagesByConversation, activity: projectedActivity, questions });
    snapshot.receipts = records.map(value => ({ id: value.command.id, scope, state: value.state }));
    return snapshot;
  }
  requestSync = () => {
    this.dirty = true;
    if (this.timer || this.running || !this.context) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.sync(); }, 1000);
  };
  async sync(): Promise<void> {
    if (this.running) { this.dirty = true; return; }
    this.running = true; this.dirty = false;
    const generation = this.generation, context = this.context;
    try {
      if (!context) return;
      if (this.view.error && !this.view.loading) { await this.setHost(context); return; }
      const status = await this.native.status();
      if (generation !== this.generation) return;
      this.update({ status });
      if (this.bridge) { await this.bridge.sync(); if (generation === this.generation) this.update({ error: undefined, syncedAt: Date.now() }); }
      else await this.directory(context, generation);
      await this.consumeHandoff();
    } catch { if (generation === this.generation) this.update({ error: "sync" }); }
    finally { this.running = false; if (this.dirty) this.requestSync(); }
  }
  async save(enabled: boolean, selectedIds: string[]): Promise<void> {
    if (this.view.saving || !this.context) return;
    const context = this.context, generation = this.generation, owner = this.owner(context);
    if (!owner || context.connection.isReadOnly || context.connection.cache.isClosed) throw new Error("watch_authorization_unavailable");
    this.update({ saving: true, error: undefined });
    try {
      const { conversations } = await this.directory(context, generation);
      const ids = [...new Set(selectedIds)].filter(id => enabled || conversations.some(value => value.id === id));
      // Disabling must remain possible after a selected chat is archived or removed.
      if (ids.length > 12 || ids.some(id => !conversations.some(value => value.id === id) && !this.preferences?.selectedIds.includes(id)) || generation !== this.generation) throw new Error("watch_selection_changed");
      const previous = this.preferences;
      const preserveScope = previous?.owner === owner && previous.enabled && enabled
        && previous.selectedIds.every(id => ids.includes(id));
      const next = watchPreferencesSchema.parse({ ...(preserveScope ? previous : newWatchPreferences(owner)), enabled, selectedIds: ids });
      this.storage.setItem(preferenceKey, JSON.stringify(next)); this.storage.removeItem(handoffKey); this.preferences = next;
      await this.setHost(context);
    } catch { if (generation === this.generation) this.update({ error: "storage" }); }
    finally { this.update({ saving: false }); }
  }
  async consumeHandoff(): Promise<void> {
    if (!this.foreground() || !this.context) return;
    const context = this.context, generation = this.generation;
    try {
      const raw = this.storage.getItem(handoffKey); if (!raw) return;
      const value = JSON.parse(raw) as { id?: unknown; scope?: unknown; expiresAt?: unknown };
      this.storage.removeItem(handoffKey);
      if (typeof value.id !== "string" || typeof value.scope !== "string" || typeof value.expiresAt !== "number" || value.expiresAt < Date.now() || value.expiresAt > Date.now() + 15 * 60_000) return;
      await this.assertConversation(context, generation, value.id, value.scope); context.open(value.id);
    } catch { /* An old identity never opens a conversation in the new workspace. */ }
  }
}

let singleton: AppleWatchSession | undefined;
export function appleWatchSession(): AppleWatchSession | undefined {
  if (nativePlatform() !== "ios") return;
  return singleton ??= new AppleWatchSession(registerPlugin<WatchNative>("TaroBirdWatch"), localStorage);
}
