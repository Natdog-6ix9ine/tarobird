import { useEffect, useId, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { ClipboardCheck, X } from "lucide-react";
import { useBackAction } from "../back-navigation.js";
import "./workflow-approval.css";

type Entry<T> = { id: string; value: T; manualOnly?: boolean };
type Controls = { later: () => void; close: () => void; count: number };

export class ApprovalQueue {
  private listeners = new Set<() => void>();
  private deferred = new Set<string>();
  private selected?: string;
  private revision = 0;
  snapshot = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(selected?: string) {
    this.selected = selected;
    this.revision++;
    this.listeners.forEach(notify => notify());
  }
  retain(ids: Set<string>) {
    for (const id of this.deferred) if (!ids.has(id)) this.deferred.delete(id);
    if (this.selected && !ids.has(this.selected)) this.update();
  }
  current<T>(entries: Entry<T>[]) {
    return entries.find(entry => entry.id === this.selected)
      ?? entries.find(entry => !entry.manualOnly && !this.deferred.has(entry.id));
  }
  defer(ids: string[]) {
    for (const id of ids) {
      this.deferred.delete(id);
      this.deferred.add(id);
    }
    this.update();
  }
  reopen<T>(entries: Entry<T>[]) {
    const next = entries.find(entry => !this.deferred.has(entry.id))
      ?? [...this.deferred].map(id => entries.find(entry => entry.id === id)).find(Boolean);
    this.update(next?.id);
  }
}

type Slot = { queue: ApprovalQueue; id: string; active: boolean };
const slots = new Set<Slot>();
const subscribers = new Set<() => void>();
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

export function WorkflowApprovalQueue<T>({ queue, entries, label, embedded, children }: {
  queue: ApprovalQueue; entries: Entry<T>[]; label: string; embedded?: boolean;
  children: (item: T, controls: Controls) => ReactNode;
}) {
  useSyncExternalStore(queue.subscribe, queue.snapshot);
  const current = queue.current(entries);
  const id = (current ?? entries[0])?.id;
  const active = !!current;
  const slot = useMemo(() => ({ queue, id, active }), [queue, id, active]);
  useLayoutEffect(() => {
    if (!id) return;
    slots.add(slot);
    subscribers.forEach(notify => notify());
    return () => {
      slots.delete(slot);
      subscribers.forEach(notify => notify());
    };
  }, [slot, id]);
  const visible = useSyncExternalStore(subscribe, () => [...slots].find(candidate => active
    ? candidate.active : candidate.queue === queue && candidate.id === id) === slot);
  if (!visible) return null;
  if (!current) return <button className={"wf-approval-launch" + (embedded ? " is-embedded" : "")} type="button"
    aria-haspopup="dialog" onClick={() => queue.reopen(entries)}>
    <ClipboardCheck size={16} aria-hidden="true"/>{label} · {entries.length}
  </button>;
  return <div key={current.id} className="wf-approval-slot">{children(current.value, {
    later: () => queue.defer([current.id]), close: () => queue.defer(entries.map(entry => entry.id)), count: entries.length,
  })}</div>;
}

export function WorkflowApprovalDialog({ title, count, close, later, children, actions, busy, inbox }: Controls & {
  title: string; children: ReactNode; actions: ReactNode; busy?: boolean; inbox?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const dismiss = () => { if (!busy) close(); };
  useBackAction(dialog, dismiss);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    heading.current?.focus({ preventScroll: true });
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className={"wf-approval" + (inbox ? " pw-inbox" : "")} aria-labelledby={headingId}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
    <div className="wf-approval-head">
      <ClipboardCheck size={19} aria-hidden="true"/>
      <h2 tabIndex={-1} id={headingId} ref={heading}>{title}</h2>
      {count > 1 && <span>待处理 {count}</span>}
      <button type="button" disabled={busy} aria-label={count > 1 ? "全部稍后处理" : "关闭"} onClick={dismiss}><X size={18}/></button>
    </div>
    <div className="wf-approval-body">{children}</div>
    <div className="wf-approval-actions">
      <button type="button" disabled={busy} onClick={later}>稍后处理</button>
      {actions}
    </div>
  </dialog>;
}
