import { SideSync } from "sidesync-native";

export type Status =
  | "same"
  | "left-only"
  | "right-only"
  | "left-newer"
  | "right-newer"
  | "different"
  | "conflict"
  | "mixed";

export type Side = "left" | "right";

export interface Meta {
  size: number;
  mtimeMs: number;
  dir: boolean;
}

export interface Counts {
  same: number;
  leftOnly: number;
  rightOnly: number;
  leftNewer: number;
  rightNewer: number;
  different: number;
  conflict: number;
}

export interface Item {
  name: string;
  /** The path below both folders, with "/" between its parts; "" for the folders themselves. */
  rel: string;
  dir: boolean;
  left: Meta | null;
  right: Meta | null;
  status: Status;
  /** The files in it by status (a file counts itself). */
  counts: Counts;
  hasChildren: boolean;
}

export interface Comparison {
  session: number;
  /** Items that are neither files nor folders (links, devices), left out. */
  skipped: number;
  root: Item;
}

export type Mode =
  | "update-ltr"
  | "update-rtl"
  | "mirror-ltr"
  | "mirror-rtl"
  | "two-way"
  | "copy-ltr"
  | "copy-rtl";

export interface Action {
  /** `mkdir`: a folder with nothing in it. */
  kind: "copy" | "overwrite" | "delete" | "mkdir";
  /** The side that changes. */
  to: Side;
  rel: string;
  size: number;
}

export interface Preview {
  plan: number;
  copies: number;
  overwrites: number;
  deletes: number;
  bytes: number;
  /** The first actions (at most 500). */
  actions: Action[];
  skipped: { rel: string; reason: string }[];
  skippedCount: number;
}

export interface Outcome {
  copied: number;
  deleted: number;
  /** Empty folders created. */
  folders: number;
  bytes: number;
  failures: { rel: string; error: string }[];
  failureCount: number;
  cancelled: boolean;
}

export interface Progress {
  items: number;
  totalItems: number;
  bytes: number;
  totalBytes: number;
}

async function request<T>(route: string, data: unknown): Promise<T> {
  return JSON.parse(await SideSync.request(route, JSON.stringify(data)));
}

let tokens = 0;
/** Names a running comparison or sync, to ask for its progress and to cancel it. */
export const newToken = () => `op-${++tokens}`;

export const api = {
  compare: (data: { left: string; right: string; excludes: string[]; byContent: boolean; token: string }) =>
    request<Comparison>("/compare", data),
  children: (session: number, rel: string) => request<Item[]>("/children", { session, rel }),
  plan: (session: number, mode: Mode, scope: string[]) => request<Preview>("/plan", { session, mode, scope }),
  apply: (session: number, plan: number, trash: boolean, token: string) =>
    request<Outcome>("/apply", { session, plan, trash, token }),
  remove: (session: number, side: Side, rel: string, trash: boolean) =>
    request<null>("/delete", { session, side, rel, trash }),
  progress: (token: string) => request<Progress>("/progress", { token }),
  cancel: (token: string) => request<null>("/cancel", { token }),
  pickFolder: (title: string) => SideSync.pickFolder(title),
  reveal: (path: string) => SideSync.reveal(path),
};
