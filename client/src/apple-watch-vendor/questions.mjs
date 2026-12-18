const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const length = value => typeof value === 'string' ? Array.from(segments.segment(value)).length : Infinity;
const bounded = (value, limit) => typeof value === 'string' && length(value) <= limit;
const id = value => typeof value === 'string' && /^[\p{L}\p{N}_.:-]{1,160}$/u.test(value);

/** Project only native ask-user forms, never generic approval/action buttons.
 * Supply authorized active messages, including pending questions older than the six-message excerpt.
 * A semantic schema change produces a new SHA-256 id, so old answers cannot target new options.
 */
export async function projectWatchQuestions(messages, allowedConversationIds, { pendingActions = [] } = {}) {
  const allowed = new Set(allowedConversationIds), output = [];
  async function visit(elements, message, depth = 0) {
    if (depth > 8) return;
    for (const element of elements ?? []) {
      if (element.disabled || output.length >= 12) continue;
      const data = element.type === 'form' && element.extra?.tarocub_questions;
      const submit = element.children?.find(e => e.name === 'askq_submit' && e.extra?.form_action_type === 'submit' && !e.disabled);
      if (data?.version === 1 && typeof data.requestId === 'string' && Array.isArray(data.questions) && submit?.actionId) {
        const messageVersion = Number.isSafeInteger(message.version) && message.version >= 0 ? message.version : undefined;
        const schema = JSON.stringify([message.id, messageVersion, submit.actionId, data.requestId, data.questions]);
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(schema));
        const form = { id: 'question_' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join(''),
          conversationId: message.conversationId, messageId: message.id, messageVersion, actionId: submit.actionId, questions: [] };
        if (pendingActions.some(frame => frame.type === 'interaction.submit' && frame.conversationId === message.conversationId
          && frame.messageId === message.id && frame.messageVersion === messageVersion && frame.actionId === submit.actionId)) continue;
        let supported = data.questions.length >= 1 && data.questions.length <= 3 && !data.notice;
        for (const q of data.questions.slice(0, 3)) {
          supported &&= bounded(q.header, 80) && bounded(q.question, 500) && q.question.trim().length > 0
            && ['multiSelect', 'required', 'allowFreeText'].every(k => typeof q[k] === 'boolean')
            && Array.isArray(q.options) && q.options.length <= 6
            && q.options.every(o => bounded(o.label, 80) && o.label.trim() && (o.description === undefined || bounded(o.description, 200)) && !o.preview)
            && [q.minSelections, q.maxSelections].every(n => n === undefined || Number.isInteger(n) && n >= 0 && n <= 7)
            && (!q.required || q.options.length > 0 || q.allowFreeText)
            && (!q.multiSelect || (q.minSelections ?? 0) <= Math.min(q.maxSelections ?? 7, q.options.length + (q.allowFreeText ? 1 : 0)));
          if (supported) form.questions.push({ title: q.header, prompt: q.question, multiple: q.multiSelect, required: q.required,
            allowsText: q.allowFreeText, minimum: q.minSelections, maximum: q.maxSelections,
            options: q.options.map(o => ({ label: o.label, detail: o.description })) });
        }
        if (messageVersion === undefined) {
          form.questions = []; form.phoneOnlyReason = '问题版本不可用，请在手机上刷新并回答。';
        } else if (!supported || new TextEncoder().encode(JSON.stringify(form)).length > 9000) {
          form.questions = []; form.phoneOnlyReason = '此问题包含较多内容或预览，请在手机完整查看并回答。';
        }
        if (id(form.messageId) && bounded(form.actionId, 256) && !output.some(f => f.id === form.id)) output.push(form);
      } else { await visit(element.children, message, depth + 1); }
    }
  }
  for (const message of messages) {
    if (output.length >= 12) break;
    if (!allowed.has(message.conversationId) || message.authorType !== 'bot' || message.status === 'deleted' || message.historyContext) continue;
    for (const block of message.blocks ?? []) if (block.type === 'card') await visit(block.elements, message);
  }
  return output;
}

export function questionValues(form, answers) {
  if (!form || form.phoneOnlyReason || !Array.isArray(answers) || answers.length !== form.questions.length || !answers.length) throw Error('question_unavailable');
  const values = {};
  form.questions.forEach((q, i) => {
    const a = answers[i];
    if (!Array.isArray(a?.selected) || !bounded(a.text, 500) || new TextEncoder().encode(a.text).length > 4000
      || a.selected.length > 6 || new Set(a.selected).size !== a.selected.length
      || !a.selected.every(n => Number.isInteger(n) && n >= 0 && n < q.options.length)) throw Error('answer_invalid');
    const text = a.text.trim(), count = a.selected.length + (text ? 1 : 0);
    if (text && !q.allowsText || q.required && !count || !q.multiple && count > 1
      || q.multiple && (count && count < (q.minimum ?? 0) || count > (q.maximum ?? 7))) throw Error('answer_invalid');
    values[`q${i}`] = q.multiple ? a.selected.map(String) : a.selected.length ? String(a.selected[0]) : '';
    if (q.allowsText) values[`q${i}_other`] = text;
  });
  return values;
}
