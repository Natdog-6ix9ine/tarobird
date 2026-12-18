import { createRoot } from "react-dom/client";
import type { HubConnection } from "../../src/connection.js";
import { HubHttpError } from "../../src/http-error.js";
import { ProjectDialog, useProjects } from "../../src/ProjectCenter.js";
import "../../src/palette-tokens.css";

const project = { id: "project", name: "Test", botId: "source", conversationId: "chat", engine: "codex",
  folders: ["/work"], memory: "/memory", pinned: false, archived: false, createdAt: 1 };
const connection = {
  state: { status: "online", user: { id: "owner" }, bots: [] },
  async http(path: string, init?: RequestInit) {
    if (path === "/api/projects") return { items: [project] };
    if (path === "/api/projects/attention" || path.endsWith("/bots")) return [];
    const response = await fetch(path, init);
    const result = await response.json();
    if (!response.ok) throw new HubHttpError(response.status, result.code);
    return result;
  },
} as unknown as HubConnection;

function View() {
  const center = useProjects(connection, true, project.conversationId);
  return center.ready && <ProjectDialog center={{ ...center, page: "detail" }} open={() => {}} quote={() => {}} general={() => {}} configure={() => {}}/>;
}

createRoot(document.getElementById("root")!).render(<View/>);
