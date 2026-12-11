import {
  batch,
  cleanup,
  colorScheme,
  computed,
  keymap,
  List,
  setColorScheme,
  signal,
  Storage,
  Text,
  View,
  type ListRef,
} from "nsh";
import { Checkbox, Input, TitleBar } from "nsh/base";
import { Menu, Window } from "nsh/desktop";
import { Icon } from "nsh-icon";
import {
  AlertTriangle,
  ArrowNarrowLeft,
  ArrowNarrowRight,
  ArrowsExchange,
  Check,
  ChevronDown,
  ChevronRight,
  Equal,
  EqualNot,
  File,
  Folder,
  FolderOpen,
  Moon,
  Refresh,
  Sun,
  X,
} from "nsh-icon-tabler";
import { api, newToken, type Comparison, type Item, type Mode, type Side, type Status } from "./api";
import { differences, formatSize, formatTime, join, orphans, parseExcludes, passes, pathOfUri, plural, type Filter } from "./format";
import { SyncDialog, type SyncRequest } from "./SyncDialog";
import { Button, Legend, looks, Segment, Segments } from "./ui";

interface Row {
  item: Item;
  depth: number;
}

interface Session {
  left: string;
  right: string;
}

const DEFAULT_EXCLUDES = ".git, node_modules, .DS_Store";
const RECENT_LIMIT = 6;

const marks: Record<Status, string> = {
  same: Equal,
  "left-only": ArrowNarrowRight,
  "right-only": ArrowNarrowLeft,
  "left-newer": ArrowNarrowRight,
  "right-newer": ArrowNarrowLeft,
  different: EqualNot,
  conflict: AlertTriangle,
  mixed: EqualNot,
};

export function App() {
  return (
    <Window
      id="main"
      title="SideSync"
      titleBar={{ style: "hidden", height: 44 }}
      defaultSize={{ width: 1240, height: 800 }}
      minSize={{ width: 1000, height: 520 }}
    >
      {() => <Workspace />}
    </Window>
  );
}

function Workspace() {
  const left = signal("");
  const right = signal("");
  const excludes = signal(DEFAULT_EXCLUDES);
  const byContent = signal(false);
  const recent = signal<Session[]>([]);

  const comparison = signal<Comparison | null>(null);
  /** What the comparison is of: the fields and options may have been edited since. */
  const compared = signal<(Session & { excludes: string; byContent: boolean }) | null>(null);
  const children = signal<Map<string, Item[]>>(new Map());
  const expanded = signal<Set<string>>(new Set());
  const filter = signal<Filter>("all");
  const selected = signal<string | null>(null);
  const busy = signal<string | null>(null);
  const scanned = signal(0);
  const error = signal<string | null>(null);
  const sync = signal<SyncRequest | null>(null);
  const removal = signal<{ side: Side; item: Item } | null>(null);
  const trash = signal(true);

  let list: ListRef | undefined;
  let token = "";

  void Storage.getItem("session").then((saved) => {
    if (!saved) return;
    try {
      const data = JSON.parse(saved);
      batch(() => {
        if (!left() && !right()) {
          left.set(data.left ?? "");
          right.set(data.right ?? "");
        }
        excludes.set(data.excludes ?? DEFAULT_EXCLUDES);
        byContent.set(!!data.byContent);
        trash.set(data.trash ?? true);
        recent.set(Array.isArray(data.recent) ? data.recent : []);
      });
    } catch {
      // A damaged entry starts the app empty.
    }
  });
  const save = () =>
    void Storage.setItem(
      "session",
      JSON.stringify({ left: left(), right: right(), excludes: excludes(), byContent: byContent(), trash: trash(), recent: recent() }),
    );

  const rows = computed<Row[]>(() => {
    const cmp = comparison();
    if (!cmp) return [];
    const [kids, open, shown] = [children(), expanded(), filter()];
    const out: Row[] = [];
    const walk = (rel: string, depth: number) => {
      for (const item of kids.get(rel) ?? []) {
        if (!passes(item, shown)) continue;
        out.push({ item, depth });
        if (item.dir && open.has(item.rel)) walk(item.rel, depth + 1);
      }
    };
    walk("", 0);
    return out;
  });
  const counts = () => comparison()?.root.counts;
  const selectedItem = computed(() => rows().find((row) => row.item.rel === selected())?.item ?? null);
  const stale = () => {
    const of = compared();
    return (
      !!of &&
      (of.left !== left().trim() ||
        of.right !== right().trim() ||
        of.excludes !== parseExcludes(excludes()).join("\n") ||
        of.byContent !== byContent())
    );
  };
  /** The comparison to act on, or none (with the reason shown) when it no longer describes the fields. */
  const current = () => {
    const cmp = comparison();
    if (!cmp || busy()) return null;
    if (stale()) {
      error.set("The folders or options changed since the comparison. Compare again first.");
      return null;
    }
    return cmp;
  };

  // The old result is of other folders or an earlier state: nothing may sync from it.
  const clear = () =>
    batch(() => {
      comparison.set(null);
      compared.set(null);
      children.set(new Map());
      selected.set(null);
      sync.set(null);
      removal.set(null);
    });

  async function compare() {
    if (busy()) return;
    const session = { left: left().trim(), right: right().trim() };
    if (!session.left || !session.right) {
      clear();
      error.set("Choose a folder on each side to compare.");
      return;
    }
    token = newToken();
    const mine = token;
    const options = { excludes: parseExcludes(excludes()), byContent: byContent() };
    batch(() => {
      busy.set("Comparing…");
      scanned.set(0);
      error.set(null);
    });
    const poll = setInterval(() => void api.progress(mine).then((p) => scanned.set(p.items)), 200);
    try {
      const cmp = await api.compare({ ...session, ...options, token: mine });
      // The folders that were open stay open, as far as they still exist.
      const kids = new Map<string, Item[]>([["", await api.children(cmp.session, "")]]);
      const open = new Set<string>();
      for (const rel of [...expanded()].sort()) {
        const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        const item = kids.get(parent)?.find((i) => i.rel === rel);
        if (!item?.dir || (parent && !open.has(parent))) continue;
        kids.set(rel, await api.children(cmp.session, rel));
        open.add(rel);
      }
      batch(() => {
        comparison.set(cmp);
        compared.set({ ...session, excludes: options.excludes.join("\n"), byContent: options.byContent });
        children.set(kids);
        expanded.set(open);
        recent.set([session, ...recent().filter((r) => r.left !== session.left || r.right !== session.right)].slice(0, RECENT_LIMIT));
      });
      save();
    } catch (e) {
      clear();
      if (String(message(e)) !== "Cancelled") error.set(message(e));
    } finally {
      clearInterval(poll);
      busy.set(null);
    }
  }

  async function toggle(item: Item, open = !expanded().has(item.rel)) {
    const cmp = comparison();
    if (!cmp || !item.dir) return;
    if (open && !children().has(item.rel)) {
      try {
        const kids = await api.children(cmp.session, item.rel);
        children.set(new Map(children()).set(item.rel, kids));
      } catch (e) {
        error.set(message(e));
        return;
      }
    }
    const next = new Set(expanded());
    if (open) next.add(item.rel);
    else next.delete(item.rel);
    expanded.set(next);
  }

  function move(by: number) {
    const all = rows();
    if (!all.length) return;
    const at = all.findIndex((row) => row.item.rel === selected());
    const index = Math.max(0, Math.min(all.length - 1, at < 0 ? 0 : at + by));
    selected.set(all[index].item.rel);
    list?.scrollToIndex({ index, viewPosition: 0.5 });
  }

  function swap() {
    batch(() => {
      const was = left();
      left.set(right());
      right.set(was);
    });
    if (comparison()) void compare();
  }

  async function pick(side: Side) {
    try {
      const path = await api.pickFolder(side === "left" ? "Choose the left folder" : "Choose the right folder");
      if (!path) return;
      (side === "left" ? left : right).set(path);
      save();
      if (left().trim() && right().trim()) void compare();
    } catch (e) {
      error.set(message(e));
    }
  }

  const startSync = (mode: Mode, scope: string[] = []) => {
    const cmp = current();
    if (cmp) sync.set({ session: cmp.session, mode, scope });
  };

  async function remove() {
    const target = removal();
    removal.set(null);
    const cmp = current();
    if (!cmp || !target) return;
    try {
      await api.remove(cmp.session, target.side, target.item.rel, trash());
    } catch (e) {
      error.set(message(e));
    }
    void compare();
  }

  function contextMenu(item: Item, at: { x: number; y: number }) {
    selected.set(item.rel);
    const of = compared();
    if (!of) return;
    void Menu.popup(
      [
        { label: "Copy to Right", disabled: !item.left, onSelect: () => startSync("copy-ltr", [item.rel]) },
        { label: "Copy to Left", disabled: !item.right, onSelect: () => startSync("copy-rtl", [item.rel]) },
        { type: "separator" },
        { label: "Reveal Left", disabled: !item.left, onSelect: () => void api.reveal(join(of.left, item.rel)) },
        { label: "Reveal Right", disabled: !item.right, onSelect: () => void api.reveal(join(of.right, item.rel)) },
        { type: "separator" },
        { label: "Delete Left…", destructive: true, disabled: !item.left, onSelect: () => removal.set({ side: "left", item }) },
        { label: "Delete Right…", destructive: true, disabled: !item.right, onSelect: () => removal.set({ side: "right", item }) },
      ],
      at,
    );
  }

  const idle = () => !sync() && !removal();
  cleanup(
    keymap.bind(
      {
        "mod+r": () => void compare(),
        f5: () => void compare(),
        "mod+shift+s": () => startSync("update-ltr"),
      },
    ),
  );
  cleanup(
    keymap.bind(
      {
        up: () => idle() && move(-1),
        down: () => idle() && move(1),
        right: () => {
          const item = selectedItem();
          if (idle() && item?.dir) void toggle(item, true);
        },
        left: () => {
          const item = selectedItem();
          if (idle() && item?.dir) void toggle(item, false);
        },
      },
      { when: "notEditing", repeat: true },
    ),
  );
  cleanup(
    keymap.bind("escape", () => {
      if (busy() && !sync()) void api.cancel(token);
      else if (removal()) removal.set(null);
    }),
  );

  const FolderField = (props: { side: Side }) => {
    const value = props.side === "left" ? left : right;
    const name = props.side === "left" ? "Left" : "Right";
    return (
      <View
        class="h-10 flex-1 flex-row items-center gap-2 rounded-lg border border-border bg-background pr-1 pl-3 focus-within:border-ring"
        onFileDrop={(e) => {
          const path = e.uris.map(pathOfUri).find(Boolean);
          if (path) value.set(path);
        }}
      >
        <Text class="w-11 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{name}</Text>
        <Input
          accessibilityLabel={`${name} folder`}
          placeholder="Choose a folder, or type or drop a path"
          value={value()}
          onChange={(e) => value.set(e.value)}
          onSubmit={() => void compare()}
          class="h-8 flex-1 text-[13px] text-foreground placeholder:text-muted-foreground"
        />
        <Button label={`Choose ${name.toLowerCase()} folder`} icon={FolderOpen} variant="ghost" onPress={() => void pick(props.side)} />
      </View>
    );
  };

  const Cell = (props: { row: Row; side: Side }) => {
    const meta = () => props.row.item[props.side];
    return (
      <View class="h-full min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden px-3" classList={{ "opacity-35": !meta() }}>
        <If when={meta()}>
          <View class="shrink" style={{ width: props.row.depth * 16 }} />
          <View class="w-4 shrink-0 items-center">
            <If when={props.row.item.dir && props.row.item.hasChildren}>
              <Icon icon={expanded().has(props.row.item.rel) ? ChevronDown : ChevronRight} size={14} class="text-muted-foreground" />
            </If>
          </View>
          <Icon
            icon={meta()?.dir ? Folder : File}
            size={16}
            class={meta()?.dir ? "text-sky-500" : "text-muted-foreground"}
          />
          <Text class={`min-w-12 flex-1 truncate text-[13px] ${props.row.item.dir ? "text-foreground" : looks[props.row.item.status].tint}`}>
            {props.row.item.name}
          </Text>
          <Text class="w-20 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{formatSize(meta()?.size ?? 0)}</Text>
          <Text class="w-32 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
            {meta()?.dir ? "" : formatTime(meta()?.mtimeMs ?? 0)}
          </Text>
        </If>
      </View>
    );
  };

  const Header = (props: { title: string }) => (
    <View class="flex-1 flex-row items-center gap-2 px-3">
      <Text class="flex-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{props.title}</Text>
      <Text class="w-20 text-right text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Size</Text>
      <Text class="w-32 text-right text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Modified</Text>
    </View>
  );

  return (
    <View class="flex-1 bg-background">
      <TitleBar class="h-11 border-b border-border bg-muted/50">
        <View class="flex-1 flex-row items-center gap-2 px-3">
          <View class="h-5 w-5 items-center justify-center rounded-md bg-primary">
            <Icon icon={ArrowsExchange} size={13} class="text-primary-foreground" />
          </View>
          <Text class="text-[13px] font-semibold text-foreground">SideSync</Text>
          <View class="flex-1" />
          <Button
            label={colorScheme() === "dark" ? "Use light appearance" : "Use dark appearance"}
            icon={colorScheme() === "dark" ? Sun : Moon}
            variant="ghost"
            onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
          />
        </View>
      </TitleBar>

      <View class="flex-row items-center gap-2 border-b border-border bg-muted/30 px-3 py-2.5">
        <FolderField side="left" />
        <Button label="Swap sides" icon={ArrowsExchange} variant="ghost" onPress={swap} />
        <FolderField side="right" />
      </View>

      <View class="flex-row items-center gap-3 border-b border-border px-3 py-2">
        <Button
          label="Compare"
          text={stale() ? "Compare again" : "Compare"}
          icon={Refresh}
          variant={comparison() && !stale() ? "secondary" : "primary"}
          disabled={!!busy()}
          onPress={() => void compare()}
        />
        <Segments>
          <Segment label="Show all" text="All" selected={filter() === "all"} onPress={() => filter.set("all")} />
          <Segment
            label="Show differences"
            text="Differences"
            count={counts() ? String(differences(counts()!)) : undefined}
            selected={filter() === "differences"}
            onPress={() => filter.set("differences")}
          />
          <Segment
            label="Show orphans"
            text="Orphans"
            count={counts() ? String(orphans(counts()!)) : undefined}
            selected={filter() === "orphans"}
            onPress={() => filter.set("orphans")}
          />
          <Segment
            label="Show same"
            text="Same"
            count={counts() ? String(counts()!.same) : undefined}
            selected={filter() === "same"}
            onPress={() => filter.set("same")}
          />
        </Segments>
        <View class="flex-1" />
        <Checkbox
          accessibilityLabel="Compare file contents"
          checked={byContent()}
          onChange={(e) => {
            byContent.set(e.checked);
            save();
          }}
          class="flex-row items-center gap-2"
          indicatorClass="h-4 w-4 items-center justify-center rounded border border-border bg-background checked:border-primary checked:bg-primary"
          indicator={<Icon icon={Check} size={12} class="text-primary-foreground" />}
        >
          <Text class="text-[13px] text-foreground">Compare contents</Text>
        </Checkbox>
        <View class="h-8 w-56 min-w-24 shrink flex-row items-center rounded-md border border-border px-2 focus-within:border-ring">
          <Input
            accessibilityLabel="Names to leave out"
            placeholder="Leave out: .git, *.tmp"
            value={excludes()}
            onChange={(e) => excludes.set(e.value)}
            onSubmit={() => void compare()}
            class="h-7 flex-1 text-[13px] text-foreground placeholder:text-muted-foreground"
          />
        </View>
        <Button
          label="Sync"
          text="Sync…"
          icon={ArrowsExchange}
          variant="primary"
          disabled={!comparison() || !!busy() || stale()}
          onPress={() => startSync("update-ltr")}
        />
      </View>

      <If when={error()}>
        <View class="flex-row items-center gap-2 border-b border-border bg-red-500/10 px-3 py-2">
          <Icon icon={AlertTriangle} size={16} class="text-red-600 dark:text-red-400" />
          <Text testID="error" class="flex-1 text-[13px] text-red-700 dark:text-red-300">
            {error()}
          </Text>
          <Button label="Dismiss" icon={X} variant="ghost" onPress={() => error.set(null)} />
        </View>
      </If>

      <If
        when={comparison()}
        else={
          <View class="flex-1 items-center justify-center gap-3 p-8">
            <If
              when={busy()}
              else={
                <>
                  <View class="h-14 w-14 items-center justify-center rounded-2xl bg-muted">
                    <Icon icon={ArrowsExchange} size={28} class="text-muted-foreground" />
                  </View>
                  <Text class="text-lg font-semibold text-foreground">Compare two folders</Text>
                  <Text class="max-w-md text-center text-[13px] text-muted-foreground">
                    Choose a folder on each side, then compare. You review every copy and delete before a sync runs.
                  </Text>
                  <If when={recent().length > 0}>
                    <View class="mt-4 w-full max-w-xl gap-1">
                      <Text class="px-3 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Recent</Text>
                      <Each of={recent()} key={(r) => `${r.left}\n${r.right}`}>
                        {(r) => (
                          <View
                            accessibilityLabel={`Open ${r().left} and ${r().right}`}
                            class="flex-row items-center gap-2 rounded-md px-3 py-2 hover:bg-accent"
                            onPress={() => {
                              batch(() => {
                                left.set(r().left);
                                right.set(r().right);
                              });
                              void compare();
                            }}
                          >
                            <Text class="flex-1 truncate text-[13px] text-foreground">{r().left}</Text>
                            <Icon icon={ArrowsExchange} size={14} class="text-muted-foreground" />
                            <Text class="flex-1 truncate text-[13px] text-foreground">{r().right}</Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </>
              }
            >
              <Text class="text-[15px] font-medium text-foreground">Comparing…</Text>
              <Text class="text-[13px] text-muted-foreground">{plural(scanned(), "item")} read</Text>
              <Button label="Cancel comparing" text="Cancel" onPress={() => void api.cancel(token)} />
            </If>
          </View>
        }
      >
        <View class="h-7 flex-row items-center border-b border-border bg-muted/30">
          <Header title="Left" />
          <View class="w-10" />
          <Header title="Right" />
        </View>
        <List
          ref={(node) => {
            list = node;
          }}
          testID="rows"
          each={rows()}
          estimatedItemSize={28}
          keyExtractor={(row) => row.item.rel}
          style={{ flex: 1 }}
          empty={
            <View class="items-center p-10">
              <Text class="text-[13px] text-muted-foreground">
                {filter() === "all" ? "Both folders are empty." : "Nothing matches this filter."}
              </Text>
            </View>
          }
        >
          {(row) => (
            <View
              accessibilityLabel={`${row().item.rel}: ${looks[row().item.status].label}`}
              class={`h-7 flex-row items-center hover:bg-accent/60 ${looks[row().item.status].wash}`}
              classList={{ "!bg-sky-500/20": selected() === row().item.rel }}
              onPress={(e) => {
                const item = row().item;
                const again = selected() === item.rel;
                selected.set(item.rel);
                if (item.dir && (again || e.clickCount !== 1)) void toggle(item);
              }}
              onContextMenu={(e) => contextMenu(row().item, e.pagePosition)}
            >
              <Cell row={row()} side="left" />
              <View class="w-10 items-center" tooltip={undefined}>
                <Icon icon={marks[row().item.status]} size={16} class={looks[row().item.status].tint} />
              </View>
              <Cell row={row()} side="right" />
            </View>
          )}
        </List>

        <If when={selectedItem()}>
          {(item) => (
            <View class="flex-row items-center gap-2 border-t border-border bg-muted/30 px-3 py-1.5">
              <View class={`h-2 w-2 rounded-full ${looks[item().status].dot}`} />
              <Text testID="selection" class="flex-1 truncate text-[13px] text-foreground">
                {item().rel} · {looks[item().status].label}
              </Text>
              <Button
                label="Copy to left"
                text="Copy to left"
                icon={ArrowNarrowLeft}
                disabled={!item().right || !!busy()}
                onPress={() => startSync("copy-rtl", [item().rel])}
              />
              <Button
                label="Copy to right"
                text="Copy to right"
                icon={ArrowNarrowRight}
                disabled={!item().left || !!busy()}
                onPress={() => startSync("copy-ltr", [item().rel])}
              />
            </View>
          )}
        </If>

        <View class="h-7 flex-row items-center gap-4 border-t border-border bg-muted/50 px-3">
          <If when={busy()} else={<Text class="text-xs text-muted-foreground">{plural(rows().length, "row")} shown</Text>}>
            <Text class="text-xs text-muted-foreground">Comparing… {plural(scanned(), "item")} read</Text>
          </If>
          <If when={(comparison()?.skipped ?? 0) > 0}>
            <Text class="text-xs text-muted-foreground">{plural(comparison()?.skipped ?? 0, "link or special file", "links and special files")} left out</Text>
          </If>
          <View class="flex-1" />
          <Legend status="left-only" count={counts()?.leftOnly ?? 0} text="left only" />
          <Legend status="right-only" count={counts()?.rightOnly ?? 0} text="right only" />
          <Legend status="left-newer" count={(counts()?.leftNewer ?? 0) + (counts()?.rightNewer ?? 0)} text="newer" />
          <Legend status="different" count={(counts()?.different ?? 0) + (counts()?.conflict ?? 0)} text="different" />
          <Legend status="same" count={counts()?.same ?? 0} text="same" />
        </View>
      </If>

      <If when={sync()}>
        {(request) => (
          <SyncDialog
            request={request()}
            trash={trash()}
            onTrashChange={(value) => {
              trash.set(value);
              save();
            }}
            onClose={(changed) => {
              sync.set(null);
              if (changed) void compare();
            }}
          />
        )}
      </If>

      <If when={removal()}>
        {(target) => (
          <View class="absolute inset-0 items-center justify-center bg-black/40" onPress={() => removal.set(null)}>
            <View class="w-[420px] gap-3 rounded-xl border border-border bg-background p-5 shadow-xl" onPress={() => {}}>
              <Text class="text-[15px] font-semibold text-foreground">
                Delete “{target().item.name}” from the {target().side} folder?
              </Text>
              <Text class="text-[13px] text-muted-foreground">
                {trash() ? "It moves to the Trash." : "It is deleted permanently."}
                {target().item.dir ? " The folder and everything in it goes." : ""}
              </Text>
              <View class="flex-row justify-end gap-2 pt-1">
                <Button label="Cancel delete" text="Cancel" onPress={() => removal.set(null)} />
                <Button label="Confirm delete" text="Delete" variant="danger" onPress={() => void remove()} />
              </View>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
