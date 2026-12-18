/**
 * Boundary adapter for TaroBird's existing iOS client. No transport, keys or auth are duplicated.
 * Native is registerPlugin('TaroBirdWatch'). sendFrame MUST bind the current authenticated Connection.
 * scope = opaque per-account + Host + network + explicit opt-in epoch, rotated on identity/revocation.
 */
import { questionValues } from './questions.mjs';

export async function createWatchBridge({ native, getScope, getSnapshot, sendFrame, openConversation, markConversationRead, recoverCommand, now = Date.now }) {
  let disposed = false;
  const busy = new Set();
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const isID = value => typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,160}$/u.test(value);
  const parse = json => {
    if (typeof json !== 'string' || new TextEncoder().encode(json).length > 48 * 1024) throw Error('invalid');
    const c = JSON.parse(json);
    if (c.version !== 1 || !isID(c.id) || !isID(c.scope) || !isID(c.conversationId)
      || !['sendMessage', 'handoff', 'answerQuestion', 'markRead'].includes(c.kind) || typeof c.text !== 'string'
      || !Number.isFinite(c.createdAt) || c.createdAt > now() + 120_000 || now() - c.createdAt >= 86_400_000) throw Error('invalid');
    if (c.kind === 'sendMessage' && (!c.text.trim() || Array.from(segments.segment(c.text)).length > 500 || new TextEncoder().encode(c.text).length > 4000)) throw Error('invalid');
    if (c.kind === 'handoff' && c.text !== '') throw Error('invalid');
    if (c.kind === 'markRead' ? (!Number.isSafeInteger(c.readSeq) || c.readSeq < 0 || c.text !== '') : c.readSeq != null) throw Error('invalid');
    if (c.kind === 'answerQuestion' && (!isID(c.questionId) || !Array.isArray(c.answers) || c.answers.length < 1 || c.answers.length > 3
      || Array.from(segments.segment(c.text)).length > 500 || new TextEncoder().encode(c.text).length > 4000)) throw Error('invalid');
    if (c.kind !== 'answerQuestion' && (c.questionId != null || c.answers != null)) throw Error('invalid');
    return c;
  };
  const listener = await native.addListener('command', async ({ json, token }) => {
    let command, ownedKey;
    try {
      if (typeof token !== 'string' || !token) throw Error('invalid_invocation');
      command = parse(json);
      if (disposed) throw Error('unavailable');
      const key = command.scope + ':' + command.id;
      // A retry must not clear the original owner's lock or resolve its native callback.
      if (busy.has(key)) return;
      busy.add(key); ownedKey = key;
      const scope = getScope();
      if (command.scope !== scope) throw Error('scope_changed');
      const snapshot = await getSnapshot();
      if (disposed || getScope() !== scope || snapshot.scope !== scope || !snapshot.enabled) throw Error('scope_changed');
      const conversation = snapshot.conversations.find(c => c.id === command.conversationId);
      if (!conversation || (['sendMessage', 'answerQuestion'].includes(command.kind) && !conversation.canSend)) throw Error('forbidden');
      if (recoverCommand && ['sendMessage', 'answerQuestion'].includes(command.kind)) {
        // The main app journal verifies the original immutable command, even
        // when an already-answered question no longer appears in the snapshot.
        const recovered = await recoverCommand(command, scope);
        if (disposed || getScope() !== scope) throw Error('scope_changed');
        if (recovered !== undefined) {
          if (!['phoneAccepted', 'delivered', 'rejected'].includes(recovered)) throw Error('invalid_receipt');
          await native.complete({ token, id: command.id, json: JSON.stringify({ id: command.id, scope, state: recovered }) });
          return;
        }
      }
      if (command.kind === 'sendMessage') {
        // Existing Connection.send validates permissions and durably enqueues this exact id.
        await sendFrame({ v: 1, type: 'message.send', clientMsgId: command.id,
          conversationId: command.conversationId, text: command.text, attachments: [] }, scope, command);
      } else if (command.kind === 'answerQuestion') {
        const form = snapshot.questions?.find(q => q.id === command.questionId && q.conversationId === command.conversationId);
        if (!Number.isSafeInteger(form?.messageVersion) || form.messageVersion < 0) {
          await native.complete({ token, id: command.id, json: JSON.stringify({ id: command.id, scope, state: 'rejected',
            reason: '问题版本已变化或不可用，请在手机上刷新并回答。' }) });
          return;
        }
        let values;
        try { values = questionValues(form, command.answers); }
        catch {
          await native.complete({ token, id: command.id, json: JSON.stringify({ id: command.id, scope, state: 'rejected' }) });
          return;
        }
        await sendFrame({ v: 1, type: 'interaction.submit', conversationId: command.conversationId,
          messageId: form.messageId, messageVersion: form.messageVersion, actionId: form.actionId, values, clientActionId: command.id }, scope, command);
      } else if (command.kind === 'markRead') {
        if (!markConversationRead || !Number.isSafeInteger(conversation.readSeq) || command.readSeq > conversation.readSeq) throw Error('invalid_read');
        await markConversationRead(command.conversationId, command.readSeq, scope);
      } else { await openConversation(command.conversationId, scope); }
      if (disposed || getScope() !== scope) throw Error('scope_changed');
      await native.complete({ token, id: command.id, json: JSON.stringify({ id: command.id, scope, state: 'phoneAccepted' }) });
    } catch {
      // No acceptance when JS is unavailable, membership changed, or persistence failed.
      if (command?.id) await native.complete({ token, id: command.id }).catch(() => {});
    } finally { if (ownedKey) busy.delete(ownedKey); }
  });
  return {
    async sync() {
      if (disposed) return;
      const scope = getScope(), snapshot = await getSnapshot();
      if (disposed || getScope() !== scope || snapshot.scope !== scope) return;
      const json = JSON.stringify(snapshot);
      if (new TextEncoder().encode(json).length > 48 * 1024) throw Error('snapshot_too_large');
      await native.publish({ json });
    },
    async acknowledge(clientMsgId, scope, delivered) {
      if (disposed || scope !== getScope() || !isID(clientMsgId)) return;
      // Call from authoritative Host message.ack / terminal rejection, NEVER send() resolution.
      await native.acknowledge({ json: JSON.stringify({ id: clientMsgId, scope, state: delivered ? 'delivered' : 'rejected' }) });
    },
    async dispose({ revoke = true } = {}) {
      disposed = true;
      // Rebinding the same phone session must not revoke the Watch's scope or
      // erase its drafts/outbox. Removal failure must still fence native work.
      try { await listener.remove(); }
      finally { if (revoke) await native.disable(); else await native.suspend(); }
    }
  };
}
