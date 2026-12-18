import { useSyncExternalStore } from "react";
import { projectListSchema, type Project } from "../../../src/client-protocol/projects.js";
import type { HubConnection } from "../connection.js";

type Snapshot = { items: Project[]; loaded: boolean; failed: boolean };
const empty: Snapshot = { items: [], loaded: false, failed: false };
const directories = new WeakMap<HubConnection, ProjectDirectory>();

class ProjectDirectory {
  private snapshot = empty;
  private listeners = new Set<() => void>();
  private request?: AbortController;

  constructor(private connection: HubConnection, readonly owner: string) {}

  read = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      window.addEventListener("focus", this.refresh);
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      window.removeEventListener("focus", this.refresh);
      this.request?.abort();
      this.snapshot = empty;
    };
  };

  private publish(snapshot: Snapshot) {
    if (!this.listeners.size || this.owner !== this.connection.state.user?.id) return;
    this.snapshot = snapshot;
    this.listeners.forEach(listener => listener());
  }

  refresh = async () => {
    // Offline (or before the first ready) keep the last snapshot; useProjects refreshes on reconnect.
    if (!this.listeners.size || this.connection.state.status !== "online") return;
    this.request?.abort();
    this.request = new AbortController();
    const { signal } = this.request;
    try {
      const { items } = projectListSchema.parse(await this.connection.http("/api/projects", { signal }));
      if (!signal.aborted) this.publish({ items, loaded: true, failed: false });
    } catch {
      // A disconnect aborts in-flight requests: that is not a directory failure, and never blanks the list.
      if (!signal.aborted && this.connection.state.status === "online") this.publish({ ...this.snapshot, failed: true });
    }
  };

  accept = (project: Project) => {
    this.request?.abort();
    const items = this.snapshot.items.slice();
    const index = items.findIndex(item => item.id === project.id);
    if (index < 0) items.unshift(project);
    else items[index] = project;
    this.publish({ ...this.snapshot, items });
  };
}

const inactive = () => () => {};
const noProjects = () => empty;

export function useProjectDirectory(connection: HubConnection, enabled: boolean) {
  const owner = connection.state.user?.id;
  let directory = enabled && owner ? directories.get(connection) : undefined;
  if (enabled && owner && directory?.owner !== owner) {
    directory = new ProjectDirectory(connection, owner);
    directories.set(connection, directory);
  }
  const snapshot = useSyncExternalStore(directory?.subscribe ?? inactive, directory?.read ?? noProjects);
  return { ...snapshot, directory };
}
