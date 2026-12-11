import type { Counts, Item } from "./api";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

const two = (n: number) => String(n).padStart(2, "0");

export function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export const differences = (c: Counts) =>
  c.leftOnly + c.rightOnly + c.leftNewer + c.rightNewer + c.different + c.conflict;

export const orphans = (c: Counts) => c.leftOnly + c.rightOnly;

export type Filter = "all" | "differences" | "orphans" | "same";

/** Whether the item, or for a folder anything in it, belongs to the filter. */
export function passes(item: Item, filter: Filter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "differences":
      return item.status !== "same";
    case "orphans":
      return orphans(item.counts) > 0 || item.status === "left-only" || item.status === "right-only";
    case "same":
      return item.counts.same > 0 || item.status === "same";
  }
}

/** The folder's path with `rel` below it, with the separator the folder uses. */
export function join(base: string, rel: string): string {
  if (!rel) return base;
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${rel.split("/").join(sep)}`;
}

/** The path of a `file:` URL (a folder dropped from the file manager). */
export function pathOfUri(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  const path = decodeURIComponent(uri.slice("file://".length).replace(/^localhost/, ""));
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

export const parseExcludes = (text: string) =>
  text
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
