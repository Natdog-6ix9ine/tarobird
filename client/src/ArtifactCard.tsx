import { useId, type ReactNode } from "react";
import { File, FileArchive, FileAudio, FileCode2, FileImage, FileSpreadsheet, FileText, FileVideo, Presentation } from "lucide-react";
import { fileKind } from "./file-kind.js";
import { formatFileLimit } from "./files.js";
import "./artifact-card.css";

const icons = {
  word: FileText, pdf: FileText, spreadsheet: FileSpreadsheet, presentation: Presentation,
  archive: FileArchive, markdown: FileText, text: FileText, code: FileCode2,
  image: FileImage, audio: FileAudio, video: FileVideo, file: File,
};

export function artifactName(name: string) {
  return name.split(/[\\/]/).at(-1) || "—";
}

export function ArtifactCard({ name, mime, size, children }: {
  name: string; mime?: string; size?: number; children: ReactNode;
}) {
  const filename = artifactName(name);
  const suffix = /\.[a-z0-9]{1,12}$/i.exec(filename);
  const extension = suffix?.index ? suffix[0] : "";
  const { kind, label } = fileKind(filename, mime);
  const Icon = icons[kind];
  const metadata = useId();
  return <div className="artifact-card" role="group" aria-label={filename} aria-describedby={metadata}>
    <div className="artifact-symbol" data-file-kind={kind} aria-hidden="true"><Icon size={21} strokeWidth={1.8}/></div>
    <div className="artifact-info">
      <div className="artifact-name" title={filename}>
        <bdi>{filename.slice(0, filename.length - extension.length)}</bdi>{extension && <bdi>{extension}</bdi>}
      </div>
      <div className="artifact-meta file-card-meta" id={metadata}>
        {kind === "markdown" ? "Markdown" : label}
        {size !== undefined && <><span aria-hidden="true">·</span><small>{formatFileLimit(size)}</small></>}
      </div>
    </div>
    <div className="artifact-actions">{children}</div>
  </div>;
}
