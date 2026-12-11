import { batch, cleanup, keymap, List, signal, Text, View } from "nsh";
import { Checkbox } from "nsh/base";
import { Icon } from "nsh-icon";
import { AlertTriangle, ArrowNarrowLeft, ArrowNarrowRight, Check, Trash } from "nsh-icon-tabler";
import { api, newToken, type Action, type Mode, type Outcome, type Preview, type Progress } from "./api";
import { formatSize, plural } from "./format";
import { Button, Segment, Segments } from "./ui";

export interface SyncRequest {
  session: number;
  mode: Mode;
  /** The items to sync, by path; none for everything. */
  scope: string[];
}

const modes: { mode: Mode; text: string; label: string; about: string }[] = [
  {
    mode: "update-ltr",
    text: "Update right",
    label: "Update right",
    about: "Copies new and newer files from left to right. Nothing is deleted.",
  },
  {
    mode: "mirror-ltr",
    text: "Mirror to right",
    label: "Mirror to right",
    about: "Makes the right folder match the left: copies every difference and deletes what is only on the right.",
  },
  {
    mode: "two-way",
    text: "Two-way",
    label: "Two-way",
    about: "Copies new and newer files in both directions. Nothing is deleted.",
  },
  {
    mode: "mirror-rtl",
    text: "Mirror to left",
    label: "Mirror to left",
    about: "Makes the left folder match the right: copies every difference and deletes what is only on the left.",
  },
  {
    mode: "update-rtl",
    text: "Update left",
    label: "Update left",
    about: "Copies new and newer files from right to left. Nothing is deleted.",
  },
];

const verbs: Record<Action["kind"], string> = { copy: "Copy", overwrite: "Overwrite", delete: "Delete", mkdir: "Create folder" };

export function SyncDialog(props: {
  request: SyncRequest;
  trash: boolean;
  onTrashChange: (trash: boolean) => void;
  /** `changed`: a sync ran, so the folders are not as compared. */
  onClose: (changed: boolean) => void;
}) {
  const { session, scope } = props.request;
  const single = props.request.mode === "copy-ltr" || props.request.mode === "copy-rtl";
  const mode = signal<Mode>(props.request.mode);
  const preview = signal<Preview | null>(null);
  const error = signal<string | null>(null);
  const progress = signal<Progress | null>(null);
  const outcome = signal<Outcome | null>(null);
  let token = "";
  let asked = 0;

  async function load(next: Mode) {
    const mine = ++asked;
    batch(() => {
      mode.set(next);
      preview.set(null);
      error.set(null);
    });
    try {
      const plan = await api.plan(session, next, scope);
      if (mine === asked) preview.set(plan);
    } catch (e) {
      if (mine === asked) error.set(e instanceof Error ? e.message : String(e));
    }
  }
  void load(props.request.mode);

  const total = () => {
    const p = preview();
    return p ? p.copies + p.overwrites + p.deletes : 0;
  };
  const running = () => !!progress() && !outcome();

  async function run() {
    const plan = preview();
    if (!plan || running() || outcome()) return;
    token = newToken();
    const mine = token;
    progress.set({ items: 0, totalItems: total(), bytes: 0, totalBytes: plan.bytes });
    const poll = setInterval(() => void api.progress(mine).then((p) => p.totalItems && !outcome() && progress.set(p)), 150);
    try {
      outcome.set(await api.apply(session, plan.plan, props.trash, mine));
    } catch (e) {
      batch(() => {
        error.set(e instanceof Error ? e.message : String(e));
        outcome.set({ copied: 0, deleted: 0, folders: 0, bytes: 0, failures: [], failureCount: 0, cancelled: false });
      });
    } finally {
      clearInterval(poll);
    }
  }

  const close = () => {
    if (running()) void api.cancel(token);
    else props.onClose(!!outcome());
  };
  cleanup(keymap.bind("escape", close, { when: "always" }));

  const fraction = () => {
    const p = progress();
    if (!p) return 0;
    return p.totalBytes > 0 ? p.bytes / p.totalBytes : p.totalItems > 0 ? p.items / p.totalItems : 0;
  };

  const Stat = (stat: { value: number; text: string; danger?: boolean }) => (
    <View class="flex-1 gap-0.5 rounded-lg border border-border px-3 py-2">
      <Text class={`text-xl font-semibold tabular-nums ${stat.danger && stat.value > 0 ? "text-red-600 dark:text-red-400" : "text-foreground"}`}>
        {stat.value.toLocaleString("en-US")}
      </Text>
      <Text class="text-xs text-muted-foreground">{stat.text}</Text>
    </View>
  );

  return (
    <View class="absolute inset-0 items-center justify-center bg-black/40 p-6">
      <View
        accessibilityLabel="Sync preview"
        role="dialog"
        class="max-h-full w-full max-w-[760px] flex-1 gap-4 rounded-xl border border-border bg-background p-5 shadow-xl"
        style={{ maxHeight: 640 }}
      >
        <View class="gap-1">
          <Text class="text-[17px] font-semibold text-foreground">
            {single ? (mode() === "copy-ltr" ? "Copy to the right folder" : "Copy to the left folder") : "Sync folders"}
          </Text>
          <Text class="text-[13px] text-muted-foreground">
            {single
              ? "Copies the selected item as it is, replacing the one on the other side."
              : modes.find((m) => m.mode === mode())?.about}
          </Text>
        </View>

        <If when={!single}>
          <View class="flex-row">
            <Segments>
              {modes.map((m) => (
                <Segment
                  label={m.label}
                  text={m.text}
                  selected={mode() === m.mode}
                  onPress={() => {
                    if (!running() && !outcome()) void load(m.mode);
                  }}
                />
              ))}
            </Segments>
          </View>
        </If>

        <If when={error()}>
          <View class="flex-row items-center gap-2 rounded-lg bg-red-500/10 px-3 py-2">
            <Icon icon={AlertTriangle} size={16} class="text-red-600 dark:text-red-400" />
            <Text class="flex-1 text-[13px] text-red-700 dark:text-red-300">{error()}</Text>
          </View>
        </If>

        <If
          when={outcome()}
          else={
            <If when={preview()} else={<View class="flex-1" />}>
              {(plan) => (
                <>
                  <View class="flex-row gap-2">
                    <Stat value={plan().copies} text="to copy" />
                    <Stat value={plan().overwrites} text="to overwrite" />
                    <Stat value={plan().deletes} text="to delete" danger />
                    <View class="flex-1 gap-0.5 rounded-lg border border-border px-3 py-2">
                      <Text class="text-xl font-semibold text-foreground tabular-nums">{formatSize(plan().bytes)}</Text>
                      <Text class="text-xs text-muted-foreground">to transfer</Text>
                    </View>
                  </View>
                  <List
                    testID="actions"
                    each={plan().actions}
                    estimatedItemSize={28}
                    keyExtractor={(a) => `${a.to}:${a.rel}`}
                    class="flex-1 rounded-lg border border-border"
                    empty={
                      <View class="items-center gap-2 p-10">
                        <Icon icon={Check} size={22} class="text-emerald-500" />
                        <Text class="text-[13px] text-muted-foreground">Nothing to do: this sync changes nothing.</Text>
                      </View>
                    }
                  >
                    {(action) => (
                      <View
                        accessibilityLabel={`${verbs[action().kind]} ${action().rel} on the ${action().to}`}
                        class="h-7 flex-row items-center gap-2 px-3"
                      >
                        <Icon
                          icon={action().kind === "delete" ? Trash : action().to === "right" ? ArrowNarrowRight : ArrowNarrowLeft}
                          size={15}
                          class={
                            action().kind === "delete"
                              ? "text-red-600 dark:text-red-400"
                              : action().kind === "overwrite"
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-sky-600 dark:text-sky-400"
                          }
                        />
                        <Text class="w-20 text-xs text-muted-foreground">{verbs[action().kind]}</Text>
                        <Text class="flex-1 truncate text-[13px] text-foreground">{action().rel}</Text>
                        <Text class="text-xs text-muted-foreground">
                          {action().kind === "delete" ? "from" : "to"} {action().to}
                        </Text>
                        <Text class="w-20 text-right text-xs text-muted-foreground tabular-nums">{formatSize(action().size)}</Text>
                      </View>
                    )}
                  </List>
                  <If when={total() > plan().actions.length}>
                    <Text class="text-xs text-muted-foreground">
                      Showing the first {plan().actions.length.toLocaleString("en-US")} of {plural(total(), "action")}.
                    </Text>
                  </If>
                  <If when={plan().skippedCount > 0}>
                    <Text testID="skipped" class="text-xs text-muted-foreground">
                      {plural(plan().skippedCount, "item")} left as {plan().skippedCount === 1 ? "it is" : "they are"}:{" "}
                      {plan().skipped
                        .slice(0, 3)
                        .map((s) => `${s.rel} (${s.reason.toLowerCase()})`)
                        .join(", ")}
                      {plan().skippedCount > 3 ? ", …" : ""}
                    </Text>
                  </If>
                </>
              )}
            </If>
          }
        >
          {(result) => (
            <View class="flex-1 gap-3">
              <View class="flex-row items-center gap-2">
                <Icon
                  icon={result().failureCount || result().cancelled ? AlertTriangle : Check}
                  size={20}
                  class={result().failureCount || result().cancelled ? "text-amber-500" : "text-emerald-500"}
                />
                <Text testID="result" class="text-[15px] font-medium text-foreground">
                  {result().cancelled ? "Stopped. " : ""}
                  {plural(result().copied, "file")} copied ({formatSize(result().bytes)}), {result().deleted} deleted
                  {result().folders ? `, ${plural(result().folders, "empty folder")} created` : ""}
                  {result().failureCount ? `, ${result().failureCount} failed` : ""}.
                </Text>
              </View>
              <If when={result().failures.length} else={<View class="flex-1" />}>
              <List
                each={result().failures}
                estimatedItemSize={28}
                keyExtractor={(f) => f.rel}
                class="flex-1 rounded-lg border border-border"
                              >
                {(failure) => (
                  <View class="min-h-7 flex-row items-center gap-3 px-3 py-1">
                    <Text class="flex-1 truncate text-[13px] text-foreground">{failure().rel}</Text>
                    <Text class="flex-1 text-xs text-red-600 dark:text-red-400">{failure().error}</Text>
                  </View>
                )}
              </List>
              </If>
            </View>
          )}
        </If>

        <If when={running()}>
          <View class="gap-1.5">
            <View class="h-1.5 overflow-hidden rounded-full bg-muted">
              <View class="h-full rounded-full bg-primary" style={{ width: `${Math.round(fraction() * 100)}%` }} />
            </View>
            <Text class="text-xs text-muted-foreground">
              {progress()?.items ?? 0} of {plural(progress()?.totalItems ?? 0, "step")} · {formatSize(progress()?.bytes ?? 0)} of{" "}
              {formatSize(progress()?.totalBytes ?? 0)}
            </Text>
          </View>
        </If>

        <View class="flex-row items-center gap-2">
          <If when={!outcome() && (preview()?.deletes ?? 0) > 0}>
            <Checkbox
              accessibilityLabel="Move deleted items to the Trash"
              checked={props.trash}
              disabled={running()}
              onChange={(e) => props.onTrashChange(e.checked)}
              class="flex-row items-center gap-2"
              indicatorClass="h-4 w-4 items-center justify-center rounded border border-border bg-background checked:border-primary checked:bg-primary"
              indicator={<Icon icon={Check} size={12} class="text-primary-foreground" />}
            >
              <Text class="text-[13px] text-foreground">Move deleted items to the Trash</Text>
            </Checkbox>
          </If>
          <View class="flex-1" />
          <If
            when={outcome()}
            else={
              <>
                <Button label={running() ? "Stop sync" : "Cancel sync"} text={running() ? "Stop" : "Cancel"} onPress={close} />
                <Button
                  label="Start sync"
                  text={total() ? `${single ? "Copy" : "Sync"} ${plural(total(), "item")}` : single ? "Copy" : "Sync"}
                  variant={(preview()?.deletes ?? 0) > 0 ? "danger" : "primary"}
                  disabled={!total() || running()}
                  onPress={() => void run()}
                />
              </>
            }
          >
            <Button label="Close sync" text="Done" variant="primary" onPress={close} />
          </If>
        </View>
      </View>
    </View>
  );
}
