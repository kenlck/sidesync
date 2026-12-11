import { expect, open, test } from "nsh/test";
import type { Counts, Item, Status } from "./src/api";

const none: Counts = { same: 0, leftOnly: 0, rightOnly: 0, leftNewer: 0, rightNewer: 0, different: 0, conflict: 0 };
const key: Record<string, keyof Counts> = {
  same: "same",
  "left-only": "leftOnly",
  "right-only": "rightOnly",
  "left-newer": "leftNewer",
  "right-newer": "rightNewer",
  different: "different",
};

function file(rel: string, status: Status): Item {
  const meta = { size: 1536, mtimeMs: Date.UTC(2026, 0, 5, 10), dir: false };
  return {
    name: rel.split("/").pop()!,
    rel,
    dir: false,
    left: status === "right-only" ? null : meta,
    right: status === "left-only" ? null : meta,
    status,
    counts: { ...none, [key[status]]: 1 },
    hasChildren: false,
  };
}

function folder(rel: string, status: Status, items: Item[]): Item {
  const counts = { ...none };
  for (const item of items) for (const k of Object.keys(counts) as (keyof Counts)[]) counts[k] += item.counts[k];
  const meta = { size: 1536 * items.length, mtimeMs: 0, dir: true };
  return { name: rel.split("/").pop()!, rel, dir: true, left: meta, right: meta, status, counts, hasChildren: items.length > 0 };
}

/** A stand-in for the Rust module: two folders that differ, and what the app asked of them. */
function backend() {
  const docs = [file("docs/notes.md", "left-newer"), file("docs/same.md", "same")];
  let top = [folder("docs", "mixed", docs), file("README.md", "same"), file("draft.txt", "left-only"), file("todo.txt", "right-only")];
  const calls: { route: string; data: any }[] = [];
  const request = async (route: string, body: string) => {
    const data = JSON.parse(body);
    calls.push({ route, data });
    switch (route) {
      case "/compare":
        if (data.left === "/missing") throw new Error("/missing is not a folder");
        if (data.right.endsWith("inside")) throw new Error("One folder is inside the other");
        return JSON.stringify({ session: 1, skipped: 0, root: folder("", "mixed", top) });
      case "/children":
        return JSON.stringify(data.rel === "" ? top : docs);
      case "/plan": {
        const mirror = data.mode === "mirror-ltr";
        const actions = [
          { kind: "copy", to: "right", rel: "draft.txt", size: 1536 },
          { kind: "overwrite", to: "right", rel: "docs/notes.md", size: 1536 },
          ...(mirror ? [{ kind: "delete", to: "right", rel: "todo.txt", size: 1536 }] : []),
        ];
        const scoped = data.scope.length ? actions.filter((a) => data.scope.includes(a.rel)) : actions;
        return JSON.stringify({
          plan: 7,
          copies: scoped.filter((a) => a.kind === "copy").length,
          overwrites: scoped.filter((a) => a.kind === "overwrite").length,
          deletes: scoped.filter((a) => a.kind === "delete").length,
          bytes: 1536 * scoped.filter((a) => a.kind !== "delete").length,
          actions: scoped,
          skipped: [],
          skippedCount: 0,
        });
      }
      case "/apply":
        top = [folder("docs", "same", docs), file("README.md", "same"), file("draft.txt", "same")];
        return JSON.stringify({ copied: 2, deleted: 1, folders: 0, bytes: 3072, failures: [], failureCount: 0, cancelled: false });
      case "/progress":
        return JSON.stringify({ items: 0, totalItems: 0, bytes: 0, totalBytes: 0 });
      default:
        return "null";
    }
  };
  return { calls, modules: { "sidesync-native": { "SideSync.request": request, "SideSync.pickFolder": async () => "/picked" } } };
}

async function start() {
  const fake = backend();
  const app = await open("./App.tsx", { width: 1240, height: 800, platform: "macos", modules: fake.modules });
  return { app, calls: fake.calls };
}

async function compare(app: Awaited<ReturnType<typeof start>>["app"]) {
  await app.type("label:Left folder", "/a");
  await app.type("label:Right folder", "/b");
  await app.press("label:Compare");
  await app.waitFor("label:draft.txt: Left only");
}

test("compares two folders and browses the result", async () => {
  const { app, calls } = await start();
  expect(app.shows("text:Compare two folders")).toBe(true);
  await compare(app);
  expect(calls[0]).toEqual({
    route: "/compare",
    data: { left: "/a", right: "/b", excludes: [".git", "node_modules", ".DS_Store"], byContent: false, token: "op-1" },
  });
  expect(app.shows("label:todo.txt: Right only")).toBe(true);
  expect(app.shows("label:docs/notes.md: Left is newer")).toBe(false);

  // A folder opens on its second press, and with the keyboard.
  await app.press("label:docs: Contains differences");
  await app.press("label:docs: Contains differences");
  await app.waitFor("label:docs/notes.md: Left is newer");
  await app.keyboard.press("left");
  await app.waitFor("label:docs/notes.md: Left is newer", { state: "gone" });
  await app.keyboard.press("right");
  await app.waitFor("label:docs/notes.md: Left is newer");
  await app.keyboard.press("down");
  expect(app.shows("text:docs/notes.md · Left is newer")).toBe(true);

  await app.press("label:Show orphans");
  expect(app.shows("label:draft.txt: Left only")).toBe(true);
  expect(app.shows("label:README.md: Same")).toBe(false);
  expect(app.shows("label:docs: Contains differences")).toBe(false);
  await app.press("label:Show differences");
  expect(app.shows("label:docs/notes.md: Left is newer")).toBe(true);
  expect(app.shows("label:docs/same.md: Same")).toBe(false);
});

test("previews a sync, runs it and compares again", async () => {
  const { app, calls } = await start();
  await compare(app);
  await app.press("label:Sync");
  await app.waitFor("label:Copy draft.txt on the right");
  expect(app.shows("label:Delete todo.txt on the right")).toBe(false);
  expect(calls.some((c) => c.route === "/apply")).toBe(false);

  await app.press("label:Mirror to right");
  await app.waitFor("label:Delete todo.txt on the right");
  expect(app.shows("text:Sync 3 items")).toBe(true);
  await app.press("label:Move deleted items to the Trash");
  await app.press("label:Start sync");
  await app.waitFor("id:result");
  expect(calls.find((c) => c.route === "/apply")?.data).toMatchObject({ session: 1, plan: 7, trash: false });
  expect(calls.filter((c) => c.route === "/compare").length).toBe(1);

  await app.press("label:Close sync");
  await app.waitFor("label:draft.txt: Same");
  expect(app.shows("label:todo.txt: Right only")).toBe(false);
  expect(calls.filter((c) => c.route === "/compare").length).toBe(2);
});

test("copies one item to the other side", async () => {
  const { app, calls } = await start();
  await compare(app);
  await app.press("label:draft.txt: Left only");
  await app.press("label:Copy to right");
  await app.waitFor("text:Copy 1 item");
  expect(calls.find((c) => c.route === "/plan")?.data).toEqual({ session: 1, mode: "copy-ltr", scope: ["draft.txt"] });
  await app.press("label:Cancel sync");
  expect(app.shows("text:Copy 1 item")).toBe(false);
  expect(calls.some((c) => c.route === "/apply")).toBe(false);
});

test("reports a folder that cannot be compared, and picks one with the dialog", async () => {
  const { app } = await start();
  await app.press("label:Compare");
  expect(app.shows("text:Choose a folder on each side to compare.")).toBe(true);
  await app.type("label:Left folder", "/missing");
  await app.press("label:Choose right folder");
  await app.waitFor("text:/missing is not a folder");
  expect(app.shows("text:/picked")).toBe(true);
});

test("a comparison that no longer matches the fields cannot sync", async () => {
  const { app, calls } = await start();
  await compare(app);

  // Options changed: the old result stays visible but nothing syncs from it.
  await app.press("label:Compare file contents");
  await app.keyboard.press("mod+shift+s");
  await app.waitFor("text:The folders or options changed since the comparison. Compare again first.");
  expect(app.shows("text:Sync folders")).toBe(false);
  await app.press("label:draft.txt: Left only");
  await app.press("label:Copy to right");
  expect(calls.some((c) => c.route === "/plan")).toBe(false);

  // The shortcut compares again.
  await app.keyboard.press("mod+r");
  await app.waitFor("text:The folders or options changed since the comparison. Compare again first.", { state: "gone" });
  expect(calls.filter((c) => c.route === "/compare").length).toBe(2);
  expect(calls.at(-2)?.data.byContent).toBe(true);

  // A failed comparison leaves nothing to sync from.
  await app.type("label:Right folder", "/a/inside");
  await app.press("label:Compare");
  await app.waitFor("text:One folder is inside the other");
  expect(app.shows("label:draft.txt: Left only")).toBe(false);
  await app.keyboard.press("mod+shift+s");
  expect(app.shows("text:Sync folders")).toBe(false);
  expect(calls.some((c) => c.route === "/plan")).toBe(false);
});

test("a folder dropped on a side becomes its path", async () => {
  const { app, calls } = await start();
  await app.dropFiles("label:Left folder", ["file:///Users/ken/My%20Docs"]);
  await app.type("label:Right folder", "/b");
  await app.press("label:Compare");
  await app.waitFor("label:draft.txt: Left only");
  expect(calls[0].data.left).toBe("/Users/ken/My Docs");
});

test("comparing with a side left blank clears the old result", async () => {
  const { app } = await start();
  await compare(app);
  await app.clear("label:Right folder");
  await app.press("label:Compare");
  await app.waitFor("text:Choose a folder on each side to compare.");
  expect(app.shows("label:draft.txt: Left only")).toBe(false);
});
