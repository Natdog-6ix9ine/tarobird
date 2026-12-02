const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const clip = (value, length) => Array.from(segments.segment(String(value ?? '')), entry => entry.segment).slice(0, length).join('');
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

/** Read only authored visible content. Runtime traces, question values, file
 * identifiers and card metadata never become Watch message text. */
function authoredContent(blocks) {
  const parts = []; let attachments = 0, additional = false, limited = false, visited = 0, length = 0;
  const append = value => {
    if (typeof value !== 'string') return;
    if (length + value.length > 64 * 1024) { limited = true; return; }
    parts.push(value); length += value.length;
  };
  const elements = (values, depth = 0) => {
    if (!Array.isArray(values)) { additional = true; return; }
    if (depth > 16) { limited = true; return; }
    for (const element of values) {
      if (++visited > 256) { limited = true; return; }
      if (element.type === 'markdown') {
        const text = element.text;
        if (typeof text === 'string') append(element.layout?.textSize === 'notation' ? text.split('\n').map(line => '> ' + line).join('\n') : text);
      } else if (['columns', 'column'].includes(element.type)) elements(element.children, depth + 1);
      else if (element.type === 'divider') append('\n---\n');
      else if (element.type === 'image') attachments++;
      else if (element.type !== 'icon') additional = true;
      // Collapsible process/thinking, interactive forms and unknown controls
      // stay on iPhone. Never recursively scrape arbitrary `extra` objects.
    }
  };
  for (const block of blocks) {
    if (block.type === 'text') append(block.text);
    else if (block.type === 'card') elements(block.elements);
    else if (['image', 'file', 'audio'].includes(block.type)) attachments++;
    else additional = true;
  }
  return { text: parts.join('\n\n'), attachments, additional, limited };
}

function projectMessage(message) {
  const content = authoredContent(message.blocks);
  const fullText = content.text;
  let text = clip(fullText, 1000);
  // Prefer a complete source line when clipped, so a partial table amount/code
  // line is never presented as a complete record. Single paragraphs retain an excerpt.
  if (text !== fullText && !text.endsWith('\n') && fullText[text.length] !== '\n') {
    const newline = text.lastIndexOf('\n');
    if (newline > 0) text = text.slice(0, newline);
  }
  const attachments = content.attachments;
  const hasAdditionalContent = content.additional || content.limited
    || /(?:!\[[^\]\n]*\]\(|\$\$|\\\[|\\\(|<(?:table|svg|img|iframe|video|audio)\b)/i.test(fullText);
  return { id: message.id, role: message.authorType, text, createdAt: message.createdAt,
    ...(text !== fullText || content.limited ? { truncated: true } : {}),
    ...(attachments ? { attachmentCount: Math.min(999, attachments) } : {}),
    ...(hasAdditionalContent ? { hasAdditionalContent: true } : {}),
    ...(['pending', 'streaming', 'complete', 'error'].includes(message.status) ? { status: message.status } : {}) };
}

/** Projects already-authorized TaroBird records. Caller filters membership BEFORE supplying records.
 * Explicit selectedIds avoids syncing the whole inbox. Attachment/tool metadata is not copied;
 * authored text stays verbatim, including links or other text the author included.
 */
export function projectWatchSnapshot({ scope, enabled, hostOnline, selectedIds, conversations,
  messagesByConversation = {}, botNames = {}, activity = {}, hostName, questions = [], now = Date.now() }) {
  const selected = new Set(selectedIds);
  const snapshot = { version: 1, scope, revision: 0, generatedAt: now, enabled, hostOnline,
    demo: false, conversations: [], receipts: [], hostName: clip(hostName, 64), questions: [] };
  if (!enabled) return snapshot;
  const candidates = conversations.filter(c => selected.has(c.id) && !c.archived && !c.hidden && c.type === 'direct').slice(0, 12);
  for (const item of candidates) {
    const a = activity[item.id] ?? {};
    const messages = (messagesByConversation[item.id] ?? [])
      .filter(m => m.conversationId === item.id && m.status !== 'deleted')
      .slice(-6).map(projectMessage)
      .filter(m => m.text.trim() || m.attachmentCount || m.hasAdditionalContent || m.status === 'streaming' || m.status === 'error');
    const state = ['idle', 'working', 'needsAttention', 'complete', 'failed'].includes(a.state) ? a.state : 'idle';
    const projected = { id: item.id, title: clip(item.title, 80), botName: clip(botNames[item.botIds?.[0]] ?? 'TaroBird', 50),
      preview: clip(messages.at(-1)?.text, 200), unread: Math.max(0, Math.min(999, Math.trunc(a.unread || 0))),
      state, updatedAt: Math.min(now, a.updatedAt ?? messages.at(-1)?.createdAt ?? item.createdAt),
      canSend: a.canSend === true, messages };
    if (Number.isSafeInteger(a.readSeq) && a.readSeq >= 0) projected.readSeq = a.readSeq;
    snapshot.conversations.push(projected);
    // Reserve room for native receipts. Trim oldest text first, never cut a JSON packet.
    while (bytes(snapshot) > 32 * 1024) {
      const largest = snapshot.conversations.filter(c => c.messages.length)
        .sort((a, b) => bytes(b.messages) - bytes(a.messages))[0];
      if (!largest) break;
      largest.messages.shift();
    }
    if (bytes(snapshot) > 32 * 1024) { snapshot.conversations.pop(); break; }
  }
  for (const form of questions.slice(0, 12)) {
    if (!snapshot.conversations.some(c => c.id === form.conversationId)) continue;
    snapshot.questions.push(form);
    while (bytes(snapshot) > 32 * 1024) {
      const largest = snapshot.conversations.filter(c => c.messages.length).sort((a, b) => bytes(b.messages) - bytes(a.messages))[0];
      if (!largest) break;
      largest.messages.shift();
    }
    if (bytes(snapshot) > 32 * 1024) {
      snapshot.questions[snapshot.questions.length - 1] = { ...form, questions: [], phoneOnlyReason: '完整问题请在手机查看并回答。' };
      if (bytes(snapshot) > 32 * 1024) snapshot.questions.pop();
    }
    const conversation = snapshot.conversations.find(c => c.id === form.conversationId);
    if (conversation) conversation.state = 'needsAttention';
  }
  return snapshot;
}
