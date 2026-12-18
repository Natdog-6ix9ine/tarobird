import { Check, CircleHelp, Clock, LoaderCircle, Square, X } from "lucide-react";

export function TaskStatusIcon({ status }: { status: string }) {
  if (status === "done") return <Check size={14} aria-hidden="true"/>;
  if (status === "error") return <X size={14} aria-hidden="true"/>;
  if (["stopped", "interrupted", "killed"].includes(status)) return <Square size={10} fill="currentColor" aria-hidden="true"/>;
  if (status === "unknown") return <CircleHelp size={14} aria-hidden="true"/>;
  if (["waiting", "paused", "waiting_answer", "waiting_approval"].includes(status)) return <Clock size={14} aria-hidden="true"/>;
  return <LoaderCircle size={14} className="spin" aria-hidden="true"/>;
}
