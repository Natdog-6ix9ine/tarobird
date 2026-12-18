import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Copy } from "lucide-react";
import type { Block, Message } from "../../src/client-protocol/index.js";
import { backgroundTaskNotice, backgroundTaskStatus } from "../../src/client-protocol/background-task.js";
import { scopedTaskLabelSchema } from "../../src/client-protocol/engine-tasks.js";
import { BackgroundTaskReference, type BackgroundSource } from "./BackgroundTaskReference.js";
import { MarkdownText } from "./MarkdownText.js";
import { writeClipboardText } from "./clipboard-write.js";
import { runProse } from "./run-presentation.js";
import { conversationPreview } from "./conversation-preview.js";
import { t } from "./i18n.js";
import "./run-presentation.css";

/** Only the producer's text report shape is collapsible. Interactive cards and
 * attachment elements keep their existing rendering and actions. */
export function isBackgroundReport(block: Extract<Block, { type: "card" }>): boolean {
  return !!backgroundTaskNotice(block) && block.elements.length >= 2
    && block.elements[0]?.type === "markdown" && block.elements.some(element => element.id === "background_context")
    && block.elements.every(element => element.type === "markdown");
}
export function ReplyCopy({ text }: { text: string }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = async () => {
    try { await writeClipboardText(text); setCopied(true); }
    catch { setCopied(false); }
  };
  return <>
    <button type="button" className="reply-copy" onClick={() => void copy()} aria-label={t("复制回复")} title={t("复制回复")}><Copy size={14}/>{copied && t("已复制")}</button>
    {copied === false && <span role="alert">{t("复制失败，请手动选择内容。")}</span>}
  </>;
}

export function BackgroundReport({ block, message, source, phase, elapsed, process, children, prose = runProse(block) }: {
  block: Extract<Block, { type: "card" }>; message: Message; source?: BackgroundSource;
  prose?: ReturnType<typeof runProse>;
  phase?: string; elapsed?: string; process?: ReactNode; children?: ReactNode;
}) {
  const notice = backgroundTaskNotice(block)!;
  const state = phase ?? backgroundTaskStatus(block);
  const task = scopedTaskLabelSchema.safeParse(block.extra?.scopedTask);
  const failed = state === "error" || (!phase && message.status === "error");
  const status = state === "done" && !notice.delivery && !failed ? t("后台任务完成")
    : state === "stopped" || state === "interrupted" ? t("后台任务已停止")
    : failed || notice.delivery || state === "partial" ? t("后台任务")
    : conversationPreview(block.elements[0]?.text ?? "") || t("后台任务更新");
  const badge = notice.delivery === "unconfirmed" ? t("交付未确认") : failed ? t("运行失败")
    : state === "partial" ? t("最终状态未确认") : state === "interrupted" ? t("运行已中断") : undefined;
  const body = useRef<HTMLDivElement>(null), bodyId = useId();
  const [height, setHeight] = useState(0), [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const node = body.current!;
    const measure = () => {
      const limit = parseFloat(getComputedStyle(node).lineHeight) * 40;
      setHeight(!phase && node.offsetHeight > limit + 1 ? node.offsetHeight : 0);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [phase]);
  return <section className="native-run is-scoped background-report" data-phase={state} aria-label={t("后台任务结果")}>
    <div className="background-report-heading">
      <BackgroundTaskReference notice={notice} message={message} source={source}
        provenance={{ status, label: task.data?.label, elapsed, badge, failed }}/>
      {process}
    </div>
    {children}
    <div id={bodyId} className={height && !expanded ? "background-prose is-clipped" : "background-prose"}
      style={{ maxHeight: height ? expanded ? height : "40lh" : undefined }} onFocusCapture={() => setExpanded(true)}>
      <div className="native-run-prose" ref={body}>{prose.map((entry, index) => <div className="card-text" key={entry.id ?? index}><MarkdownText text={entry.text!} reply/></div>)}</div>
    </div>
    <div className="native-run-actions">
      {!!height && <button type="button" className="background-expand" aria-expanded={expanded} aria-controls={bodyId} onClick={() => setExpanded(value => !value)}>{t(expanded ? "收起全文" : "展开全文")}<ChevronDown size={14}/></button>}
      {!!prose.length && <ReplyCopy text={prose.map(entry => entry.text).join("\n\n")}/>}
    </div>
  </section>;
}
