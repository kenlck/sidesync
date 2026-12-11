import { Text, View, type JSX } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "nsh-icon";
import type { Status } from "./api";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const variants: Record<Variant, string> = {
  primary: "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80",
  secondary: "border border-border bg-background text-foreground hover:bg-accent active:bg-accent/70",
  ghost: "text-foreground hover:bg-accent active:bg-accent/70",
  danger: "bg-destructive text-white hover:bg-destructive/90 active:bg-destructive/80",
};

export function Button(props: {
  label: string;
  /** Shown beside the icon; an icon alone when left out. */
  text?: string;
  icon?: string;
  variant?: Variant;
  disabled?: boolean;
  selected?: boolean;
  onPress: () => void;
}) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      tooltip={props.text ? undefined : <Hint text={props.label} />}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`h-8 flex-row items-center justify-center gap-1.5 rounded-md ${props.text ? "px-3" : "w-8"} disabled:opacity-40 selected:bg-accent ${variants[props.variant ?? "secondary"]}`}
    >
      {props.icon ? <Icon icon={props.icon} size={16} /> : null}
      {props.text ? <Text class="text-[13px] font-medium">{props.text}</Text> : null}
    </BaseButton>
  );
}

export function Hint(props: { text: string }) {
  return (
    <View class="rounded-md bg-foreground px-2 py-1">
      <Text class="text-xs text-background">{props.text}</Text>
    </View>
  );
}

/** One of a row of choices; the chosen one is raised. */
export function Segment(props: { label: string; text: string; count?: string; selected: boolean; onPress: () => void }) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      selected={props.selected}
      onPress={props.onPress}
      class="h-7 flex-row items-center gap-1.5 rounded-[5px] px-2.5 text-muted-foreground hover:text-foreground selected:bg-background selected:text-foreground selected:shadow-sm"
    >
      <Text class="text-[13px] font-medium">{props.text}</Text>
      {props.count ? <Text class="text-xs text-muted-foreground">{props.count}</Text> : null}
    </BaseButton>
  );
}

export function Segments(props: { children: JSX.Element }) {
  return <View class="flex-row items-center gap-0.5 rounded-md bg-muted p-0.5">{props.children}</View>;
}

export interface StatusLook {
  label: string;
  /** The text color of the mark and of the names it tints. */
  tint: string;
  /** The row's wash. */
  wash: string;
  dot: string;
}

export const looks: Record<Status, StatusLook> = {
  same: { label: "Same", tint: "text-muted-foreground", wash: "", dot: "bg-zinc-400" },
  "left-only": { label: "Left only", tint: "text-sky-600 dark:text-sky-400", wash: "bg-sky-500/8", dot: "bg-sky-500" },
  "right-only": {
    label: "Right only",
    tint: "text-violet-600 dark:text-violet-400",
    wash: "bg-violet-500/8",
    dot: "bg-violet-500",
  },
  "left-newer": {
    label: "Left is newer",
    tint: "text-amber-600 dark:text-amber-400",
    wash: "bg-amber-500/8",
    dot: "bg-amber-500",
  },
  "right-newer": {
    label: "Right is newer",
    tint: "text-amber-600 dark:text-amber-400",
    wash: "bg-amber-500/8",
    dot: "bg-amber-500",
  },
  different: { label: "Different", tint: "text-rose-600 dark:text-rose-400", wash: "bg-rose-500/8", dot: "bg-rose-500" },
  conflict: {
    label: "File on one side, folder on the other",
    tint: "text-red-600 dark:text-red-400",
    wash: "bg-red-500/10",
    dot: "bg-red-500",
  },
  mixed: { label: "Contains differences", tint: "text-foreground", wash: "", dot: "bg-zinc-400" },
};

export function Legend(props: { status: Status; count: number; text: string }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <View class={`h-2 w-2 rounded-full ${looks[props.status].dot}`} />
      <Text class="text-xs text-muted-foreground">
        {props.count.toLocaleString("en-US")} {props.text}
      </Text>
    </View>
  );
}
