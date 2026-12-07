import { Badge, Group, Text, Tooltip } from "@mantine/core";
import {
  IconArrowsExchange,
  IconArrowsVertical,
  IconBan,
  IconBug,
  IconCamera,
  IconCheck,
  IconCircleCheck,
  IconCircleDashed,
  IconCircleMinus,
  IconCircleX,
  IconClipboardCheck,
  IconCompass,
  IconCursorText,
  IconEye,
  IconFileDownload,
  IconFileText,
  IconFlag,
  IconFolder,
  IconHandStop,
  IconHourglass,
  IconKeyboard,
  IconLink,
  IconListCheck,
  IconLoader2,
  IconPencil,
  IconPointer,
  IconRoute,
  IconSearch,
  IconSelector,
  IconShieldLock,
  IconSparkles,
  IconTerminal2,
  IconUpload,
  IconWorld,
  IconWorldSearch,
  IconX,
} from "@tabler/icons-react";
import type { ComponentType, ReactNode } from "react";
import { ENV_META, STATUS_META } from "../theme";

type Icon = ComponentType<{ size?: number | string; stroke?: number; className?: string }>;

/** Human labels and icons for tools, so the activity feed reads as actions rather than function names. */
const TOOL_META: Record<
  string,
  {
    icon: Icon;
    verb: string;
    group: "browser" | "verify" | "plan" | "evidence" | "file" | "human" | "knowledge" | "system" | "web";
  }
> = {
  browser_open: { icon: IconWorld, verb: "Open page", group: "browser" },
  browser_inspect: { icon: IconEye, verb: "Inspect page", group: "browser" },
  browser_click: { icon: IconPointer, verb: "Click", group: "browser" },
  browser_double_click: { icon: IconPointer, verb: "Double-click", group: "browser" },
  browser_hover: { icon: IconPointer, verb: "Hover", group: "browser" },
  browser_fill: { icon: IconCursorText, verb: "Type into", group: "browser" },
  browser_select: { icon: IconSelector, verb: "Select in", group: "browser" },
  browser_press: { icon: IconKeyboard, verb: "Press key", group: "browser" },
  browser_scroll: { icon: IconArrowsVertical, verb: "Scroll", group: "browser" },
  browser_wait: { icon: IconHourglass, verb: "Wait", group: "browser" },
  browser_screenshot: { icon: IconCamera, verb: "Screenshot", group: "evidence" },
  browser_new_tab: { icon: IconWorld, verb: "New tab", group: "browser" },
  browser_switch_tab: { icon: IconLink, verb: "Switch tab", group: "browser" },
  browser_close_tab: { icon: IconX, verb: "Close tab", group: "browser" },
  test_add_discovery: { icon: IconCompass, verb: "Discovered", group: "plan" },
  test_create_suite: { icon: IconListCheck, verb: "Created suite", group: "plan" },
  test_create_case: { icon: IconListCheck, verb: "Planned case", group: "plan" },
  test_update_case: { icon: IconRoute, verb: "Started case", group: "plan" },
  test_record_assertion: { icon: IconClipboardCheck, verb: "Assertion", group: "verify" },
  test_record_observation: { icon: IconSparkles, verb: "AI observation", group: "verify" },
  test_record_result: { icon: IconFlag, verb: "Recorded result", group: "verify" },
  test_mark_blocked: { icon: IconBan, verb: "Marked blocked", group: "verify" },
  test_mark_not_tested: { icon: IconCircleMinus, verb: "Marked not tested", group: "verify" },
  test_finish: { icon: IconCheck, verb: "Finished testing", group: "plan" },
  evidence_capture: { icon: IconCamera, verb: "Captured evidence", group: "evidence" },
  evidence_console: { icon: IconBug, verb: "Read console", group: "evidence" },
  evidence_failed_requests: { icon: IconBug, verb: "Checked network errors", group: "evidence" },
  evidence_page_errors: { icon: IconBug, verb: "Checked page errors", group: "evidence" },
  file_upload: { icon: IconUpload, verb: "Upload file", group: "file" },
  file_wait_for_download: { icon: IconFileDownload, verb: "Download", group: "file" },
  file_inspect_download: { icon: IconSearch, verb: "Analysed download", group: "file" },
  control_request_user_input: { icon: IconHandStop, verb: "Asked you to take over", group: "human" },
  control_request_approval: { icon: IconShieldLock, verb: "Asked for approval", group: "human" },
  control_complete: { icon: IconCheck, verb: "Completed", group: "plan" },
  knowledge_search: { icon: IconSearch, verb: "Searched knowledge", group: "knowledge" },
  web_search: { icon: IconWorldSearch, verb: "Searched the web", group: "web" },
  web_fetch: { icon: IconWorld, verb: "Read page", group: "web" },
  system_run_command: { icon: IconTerminal2, verb: "Ran", group: "system" },
  system_read_file: { icon: IconFileText, verb: "Read", group: "system" },
  system_write_file: { icon: IconPencil, verb: "Wrote", group: "system" },
  system_edit_file: { icon: IconPencil, verb: "Edited", group: "system" },
  system_list_files: { icon: IconFolder, verb: "Listed", group: "system" },
  system_search_files: { icon: IconSearch, verb: "Searched files for", group: "system" },
  agent_handoff: { icon: IconArrowsExchange, verb: "Handed off", group: "plan" },
};

export const GROUP_COLOR: Record<string, string> = {
  browser: "indigo",
  verify: "teal",
  plan: "gray",
  evidence: "cyan",
  file: "grape",
  human: "yellow",
  knowledge: "blue",
  system: "dark",
  web: "blue",
};

export function toolMeta(name: string) {
  return (
    TOOL_META[name] ?? {
      icon: IconCircleDashed,
      verb: name
        .replace(/^[a-z]+_/, "")
        .replaceAll("_", " ")
        .replace(/^./, (c) => c.toUpperCase()),
      group: "plan" as const,
    }
  );
}

export function StatusIcon({ status, size = 16 }: { status: string | null | undefined; size?: number }) {
  const s = status ?? "PLANNED";
  const color = `var(--mantine-color-${STATUS_META[s]?.color ?? "gray"}-6)`;
  const common = { size, stroke: 2, style: { color, flexShrink: 0 } } as const;
  if (s === "PASS") return <IconCircleCheck {...common} />;
  if (s === "FAIL") return <IconCircleX {...common} />;
  if (s === "BLOCKED") return <IconBan {...common} />;
  if (s === "INCONCLUSIVE") return <IconHourglass {...common} />;
  if (s === "SKIPPED") return <IconCircleMinus {...common} />;
  if (s === "NOT_TESTED") return <IconCircleDashed {...common} />;
  if (s === "RUNNING") return <IconLoader2 {...common} className="spin" />;
  return <IconCircleDashed {...common} style={{ ...common.style, color: "var(--app-text-3)" }} />;
}

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const meta = STATUS_META[status ?? "PLANNED"] ?? STATUS_META.PLANNED!;
  return (
    <Badge color={meta.color} size="sm" leftSection={<StatusIcon status={status} size={12} />}>
      {meta.label}
    </Badge>
  );
}

export function EnvBadge({ kind, size = "sm" }: { kind: string; size?: "xs" | "sm" | "md" }) {
  const meta = ENV_META[kind] ?? ENV_META.unknown!;
  return (
    <Tooltip
      label={
        kind === "production" || kind === "unknown"
          ? "Production. With Automatic actions, reads are allowed, changes need approval or are blocked, and a network guard stops unapproved writes. The project's allowed actions can change this."
          : "Non-production. With Automatic actions, the agent may change test data within the run's scope. The project's allowed actions can change this."
      }
      multiline
      w={260}
    >
      <Badge
        data-testid="env-badge"
        color={meta.color}
        size={size}
        variant={kind === "production" || kind === "unknown" ? "filled" : "light"}
      >
        {meta.label}
      </Badge>
    </Tooltip>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div>
      <div className="eyebrow">{label}</div>
      <Tooltip label={hint} disabled={!hint}>
        <Text fw={650} size="lg" className="tabular" lh={1.3}>
          {value}
        </Text>
      </Tooltip>
    </div>
  );
}

export function EmptyState({
  icon: I,
  title,
  children,
}: {
  icon: Icon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div style={{ display: "grid", placeItems: "center", height: "100%", padding: 24 }}>
      <div style={{ textAlign: "center", maxWidth: 360 }}>
        <div
          style={{
            width: 44,
            height: 44,
            margin: "0 auto 12px",
            borderRadius: 12,
            display: "grid",
            placeItems: "center",
            background: "var(--app-surface-2)",
            border: "1px solid var(--app-border)",
            color: "var(--app-text-3)",
          }}
        >
          <I size={22} stroke={1.6} />
        </div>
        <Text fw={600} size="sm">
          {title}
        </Text>
        {children && (
          <Text size="sm" c="var(--app-text-3)" mt={4}>
            {children}
          </Text>
        )}
      </div>
    </div>
  );
}

export function Kv({ k, children }: { k: string; children: ReactNode }) {
  return (
    <Group gap={6} wrap="nowrap" align="baseline">
      <Text size="xs" c="var(--app-text-3)" w={92} style={{ flexShrink: 0 }}>
        {k}
      </Text>
      <Text size="sm" className="selectable" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        {children}
      </Text>
    </Group>
  );
}

export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

export function relativeTime(iso: string | number) {
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  const d = (Date.now() - t) / 1000;
  if (d < 45) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86_400) return `${Math.round(d / 3600)} h ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Agent states in plain language for the status pill. */
export const STATE_LABEL: Record<string, string> = {
  IDLE: "Idle",
  UNDERSTANDING_GOAL: "Understanding the goal",
  CLASSIFYING_ENVIRONMENT: "Checking the environment",
  LOADING_PROJECT_KNOWLEDGE: "Loading project knowledge",
  DISCOVERING: "Exploring the app",
  PLANNING: "Planning tests",
  EXECUTING: "Running tests",
  WAITING_FOR_APPROVAL: "Waiting for your approval",
  WAITING_FOR_USER: "Waiting for you",
  VERIFYING: "Verifying results",
  INVESTIGATING_FAILURE: "Investigating a failure",
  RECOVERING: "Recovering",
  RECONCILING_COVERAGE: "Reconciling coverage",
  GENERATING_REPORT: "Writing the report",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  FAILED: "Failed",
};

/**
 * The status line for a chat. A chat that has not opened a site or planned tests (a question, coding, research) is a
 * conversation, so it gets plain labels instead of the testing phases ("Exploring the app", "Writing the report").
 */
export function stateLabel(run: { state: string; url: string; planVersion: number }): string {
  const testing = run.planVersion > 0 || /^https?:/.test(run.url);
  if (
    !testing &&
    !run.state.startsWith("WAITING") &&
    !["COMPLETED", "CANCELLED", "FAILED"].includes(run.state)
  )
    return "Working";
  return STATE_LABEL[run.state] ?? run.state;
}
