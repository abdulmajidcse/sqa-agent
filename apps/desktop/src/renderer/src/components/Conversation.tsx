import {
  ActionIcon,
  Badge,
  Button,
  Combobox,
  Group,
  Kbd,
  Loader,
  ScrollArea,
  Stack,
  Text,
  Textarea,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArrowUp,
  IconBolt,
  IconClipboardCheck,
  IconFileTypeDocx,
  IconFileTypePdf,
  IconMarkdown,
  IconMessagePlus,
  IconPaperclip,
  IconPlayerStop,
  IconReportAnalytics,
  IconRoute,
  IconShieldLock,
  IconSparkles,
  IconWorld,
} from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MAX_ATTACHMENTS, MAX_GOAL_LENGTH } from "../../../shared/channels";
import { call } from "../api";
import { type FeedItem, type UserTab, useStore } from "../store";
import { AgentsMenu } from "./AgentsMenu";
import {
  AttachButton,
  AttachmentChips,
  addFiles,
  type MentionedDoc,
  notifyAttachError,
  type PickedFile,
  useMentions,
} from "./Attachments";
import { CredentialsForm } from "./CredentialsForm";
import { ErrorBoundary } from "./ErrorBoundary";
import { Markdown } from "./Markdown";
import { ModelMenu } from "./ModelMenu";
import { ModeMenu, useMode } from "./ModeMenu";
import { ScreenshotToggle } from "./ScreenshotToggle";
import { duration, GROUP_COLOR, stateLabel, toolMeta } from "./ui";
import { VoiceDictation } from "./VoiceDictation";
import { WorkspaceMenu } from "./WorkspaceMenu";

const SUGGESTIONS = [
  { icon: IconShieldLock, text: "Test the complete login flow of https://… and give me a report." },
  { icon: IconClipboardCheck, text: "Smoke-test the main pages and report any console or network errors." },
  { icon: IconRoute, text: "Find the failing tests in this folder and fix them." },
  { icon: IconWorld, text: "Search the web for the latest release notes and summarise them." },
];

type ToolItem = Extract<FeedItem, { kind: "tool" }>;

function ToolRow({ item }: { item: ToolItem }) {
  const meta = toolMeta(item.tool);
  const I = meta.icon;
  const color =
    item.status === "error"
      ? "red"
      : item.status === "denied"
        ? "orange"
        : (GROUP_COLOR[meta.group] ?? "gray");
  // Drop notes that only repeat the action ("Evidence" under "Captured evidence", "Start" under "Started case").
  const reason =
    item.reason &&
    !meta.verb.toLowerCase().includes(item.reason.toLowerCase().replace(/[.]$/, "")) &&
    !/^(start|done|verify|record|evidence)$/i.test(item.reason)
      ? item.reason
      : undefined;
  const detail = item.error ?? reason;
  return (
    <div className="timeline-row rise" data-status={item.status} data-testid="feed-tool">
      <div
        className="step-icon"
        style={{
          background: `var(--mantine-color-${color}-light)`,
          color: `var(--mantine-color-${color}-light-color)`,
        }}
      >
        {item.status === "running" ? <Loader size={12} color={color} /> : <I size={13} stroke={2} />}
      </div>
      <div style={{ minWidth: 0 }}>
        <Text size="sm" fw={500} lh={1.35} truncate>
          {meta.verb}
          {item.target && (
            <Text span c="var(--app-text-2)" fw={400}>
              {" "}
              “{item.target}”
            </Text>
          )}
        </Text>
        {detail && (
          <Text
            size="xs"
            c={item.status === "error" ? "red" : item.status === "denied" ? "orange" : "var(--app-text-3)"}
            lineClamp={2}
            lh={1.4}
          >
            {item.status === "denied" ? "Not allowed: " : ""}
            {detail}
          </Text>
        )}
      </div>
      <Tooltip label={`${item.tool} · step #${item.seq}`}>
        <Text size="xs" c="var(--app-text-3)" className="tabular" pt={2}>
          {item.durationMs !== undefined ? duration(item.durationMs) : ""}
        </Text>
      </Tooltip>
    </div>
  );
}

/** Links in answers open as a tab in the user's browser pane, never in the app window. */
function openLink(url: string) {
  const { projectId, set } = useStore.getState();
  call<UserTab[]>("browser:newTab", { projectId, address: url }).then(
    (tabs) => set({ browserTabs: tabs }),
    () => undefined,
  );
}

function Message({
  role,
  text,
  attachments,
  agent,
}: {
  role: string;
  text: string;
  attachments?: string[];
  agent?: string;
}) {
  if (role === "user")
    return (
      <Stack gap={4} align="flex-end" my={6} className="rise">
        <div
          className="selectable"
          data-testid="user-message"
          style={{
            maxWidth: "85%",
            padding: "8px 12px",
            borderRadius: "14px 14px 4px 14px",
            background: "var(--mantine-color-indigo-filled)",
            color: "white",
            fontSize: 13.5,
            lineHeight: 1.45,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            maxHeight: 320,
            overflowY: "auto",
          }}
        >
          {text}
        </div>
        {!!attachments?.length && (
          <Group gap={4} justify="flex-end" style={{ maxWidth: "85%" }} data-testid="message-attachments">
            {attachments.map((a) => (
              <Badge key={a} size="sm" variant="light" color="gray" leftSection={<IconPaperclip size={11} />}>
                {a}
              </Badge>
            ))}
          </Group>
        )}
      </Stack>
    );
  return (
    <Group gap={8} wrap="nowrap" align="flex-start" my={6} className="rise">
      <div
        className="step-icon"
        style={{ background: "var(--app-accent-soft)", color: "var(--mantine-color-indigo-6)" }}
      >
        <IconSparkles size={13} />
      </div>
      <div style={{ minWidth: 0, flex: 1 }} data-testid="assistant-message">
        {agent && (
          <Text size="xs" fw={600} c="var(--app-text-3)" mb={2} data-testid="message-agent">
            {agent}
          </Text>
        )}
        <Markdown text={text} onLink={openLink} />
      </div>
    </Group>
  );
}

/** Events worth a line in the feed; everything else stays in the step log. */
const NOTABLE: Record<string, (p: unknown) => { text: string; color: string } | null> = {
  takeover: () => ({ text: "You took control of the browser", color: "yellow" }),
  navigation_blocked: (p) => ({
    text: `Blocked navigation to ${(p as { url: string }).url}`,
    color: "orange",
  }),
  network_blocked: (p) => {
    const r = p as { method: string; url: string };
    return { text: `Network guard blocked ${r.method} ${r.url}`, color: "orange" };
  },
  result_rejected: (p) => ({
    text: `Result rejected: ${((p as { violations?: string[] }).violations ?? []).join("; ")}`,
    color: "orange",
  }),
  approval_decided: (p) => ({
    text: `Approval decision: ${(p as { decision: string }).decision.replace("_", " ")}`,
    color: "gray",
  }),
  loop_detected: () => ({ text: "Loop detected — the agent changed approach", color: "orange" }),
  run_failed: (p) => ({ text: `Run failed: ${(p as { error?: string }).error ?? ""}`, color: "red" }),
  report_generated: () => ({ text: "Report written (HTML, JSON, JUnit)", color: "teal" }),
};

function EventLine({ event, payload }: { event: string; payload: unknown }) {
  const n = NOTABLE[event]?.(payload);
  if (!n) return null;
  return (
    <Group gap={8} my={4} px={8} wrap="nowrap" className="rise">
      <span
        className="status-dot"
        style={{ background: `var(--mantine-color-${n.color}-5)`, marginLeft: 7 }}
      />
      <Text size="xs" c="var(--app-text-2)" lineClamp={2}>
        {n.text}
      </Text>
    </Group>
  );
}

interface ReportSummary {
  cases: { status: string | null }[];
  summary: string | null;
  reports: { format: string }[];
}

/**
 * The report, handed over in the chat when a run ends, like a file a desktop assistant gives back: the outcome, case
 * totals, and buttons to save it as PDF, Word or Markdown, or open the HTML report.
 */
function ReportCard({ runId }: { runId: string }) {
  const [d, setD] = useState<ReportSummary | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  useEffect(() => {
    call<ReportSummary>("runs:detail", { runId }).then(setD, () => setD(null));
  }, [runId]);
  // A general chat (an answer, no test cases) has nothing to report.
  if (!d || d.cases.length === 0) return null;
  const totals = new Map<string, number>();
  for (const c of d.cases)
    totals.set(c.status ?? "NOT_TESTED", (totals.get(c.status ?? "NOT_TESTED") ?? 0) + 1);
  const save = async (format: "pdf" | "docx" | "md") => {
    setSaving(format);
    try {
      const r = await call<{ saved: boolean; name?: string }>("reports:export", { runId, format });
      if (r.saved) notifications.show({ title: "Report saved", message: r.name, color: "teal" });
    } catch (e) {
      notifications.show({
        title: "Could not save the report",
        message: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""),
        color: "red",
      });
    } finally {
      setSaving(null);
    }
  };
  const COLOR: Record<string, string> = {
    PASS: "teal",
    FAIL: "red",
    BLOCKED: "orange",
    INCONCLUSIVE: "yellow",
    SKIPPED: "gray",
    NOT_TESTED: "gray",
  };
  return (
    <div
      className="rise"
      data-testid="chat-report"
      style={{
        margin: "8px 0 8px 30px",
        border: "1px solid var(--app-border)",
        borderRadius: 12,
        padding: 12,
        background: "var(--app-surface)",
      }}
    >
      <Group gap={8} mb={6} wrap="nowrap">
        <IconReportAnalytics size={16} color="var(--mantine-color-indigo-6)" />
        <Text size="sm" fw={600}>
          Test report
        </Text>
        <Text size="xs" c="var(--app-text-3)">
          {d.cases.length} case{d.cases.length === 1 ? "" : "s"}
        </Text>
      </Group>
      {totals.size > 0 && (
        <Group gap={4} mb={8}>
          {[...totals].map(([k, n]) => (
            <Badge key={k} size="sm" variant="light" color={COLOR[k] ?? "gray"}>
              {n} {k.replace("_", " ").toLowerCase()}
            </Badge>
          ))}
        </Group>
      )}
      <Group gap={6}>
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<IconFileTypePdf size={14} />}
          loading={saving === "pdf"}
          onClick={() => save("pdf")}
        >
          PDF
        </Button>
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<IconFileTypeDocx size={14} />}
          loading={saving === "docx"}
          onClick={() => save("docx")}
        >
          Word
        </Button>
        <Button
          size="compact-xs"
          variant="light"
          leftSection={<IconMarkdown size={14} />}
          loading={saving === "md"}
          onClick={() => save("md")}
        >
          Markdown
        </Button>
        {d.reports.some((r) => r.format === "html") && (
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            onClick={() => call("reports:open", { runId, format: "html" })}
          >
            Open HTML
          </Button>
        )}
      </Group>
    </div>
  );
}

/** Plan-bookkeeping calls (create case, start case…) are hidden by default once they succeed. */
const isBookkeeping = (f: FeedItem) =>
  f.kind === "tool" && toolMeta(f.tool).group === "plan" && f.status === "ok";

/** What the composer sends with a goal besides its text. */
export interface StartExtras {
  /** Tokens of files read by the main process. */
  attachments: string[];
  /** Ids of project documents mentioned with `@`. */
  mentions: string[];
  /** Names shown under the message in the feed. */
  names: string[];
}

/** Goal composer and the live activity feed. */
export function Conversation({
  onStart,
  onNewChat,
  onManageModels,
}: {
  onStart: (goal: string, extra?: StartExtras) => Promise<void>;
  onNewChat: () => void;
  onManageModels: () => void;
}) {
  const run = useStore((s) => s.run);
  const projectId = useStore((s) => s.projectId);
  const { cycle } = useMode();
  const [goal, setGoal] = useState("");
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [docs, setDocs] = useState<MentionedDoc[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const active = !!run && !run.finished;
  const feed = run?.feed ?? [];
  const items = useMemo(() => (showAll ? feed : feed.filter((f) => !isBookkeeping(f))), [feed, showAll]);
  const hiddenCount = feed.filter(isBookkeeping).length;

  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the feed while the user is at the bottom.
  useEffect(() => {
    if (stick.current) viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: "smooth" });
  }, [items.length]);

  const mentions = useMentions({
    projectId,
    goal,
    setGoal,
    caret: () => input.current?.selectionStart ?? goal.length,
    onMention: (d) => setDocs((cur) => (cur.some((x) => x.id === d.id) ? cur : [...cur, d])),
    onFile: (f) => attach([f]),
  });

  const attach = (picked: PickedFile[]) =>
    setFiles((cur) => {
      const next = [...cur, ...picked];
      if (next.length + docs.length > MAX_ATTACHMENTS) {
        notifyAttachError(new Error(`a goal can carry up to ${MAX_ATTACHMENTS} files and documents`));
        for (const f of next.slice(MAX_ATTACHMENTS - docs.length))
          void call("attachments:discard", { token: f.token });
        return next.slice(0, Math.max(0, MAX_ATTACHMENTS - docs.length));
      }
      return next;
    });
  const attachLocal = (list: File[]) => {
    if (!list.length) return;
    addFiles(list).then(attach, notifyAttachError);
  };

  const waiting = active && !!run.userInput;
  const minLength = 1;
  const start = async (text = goal) => {
    if (text.trim().length < minLength || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Only documents still mentioned in the text are sent.
      const used = docs.filter((d) => text.includes(`@${d.title}`));
      await onStart(text.trim(), {
        attachments: files.map((f) => f.token),
        mentions: used.map((d) => d.id),
        names: [...files.map((f) => f.name), ...used.map((d) => `@${d.title}`)],
      });
      setGoal("");
      setFiles([]);
      setDocs([]);
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" style={{ height: "100%" }}>
      <div className="panel-header">
        <Text size="sm" fw={600}>
          Agent
        </Text>
        {run && (
          <Badge
            size="sm"
            color={active ? "indigo" : run.state === "COMPLETED" ? "teal" : "red"}
            leftSection={active ? <Loader size={9} color="indigo" /> : undefined}
          >
            {stateLabel(run)}
          </Badge>
        )}
        <div style={{ flex: 1 }} />
        {run && (
          <Tooltip label="New chat (⌘⇧O). Running chats keep going.">
            <ActionIcon size="sm" variant="subtle" color="gray" aria-label="New chat" onClick={onNewChat}>
              <IconMessagePlus size={15} />
            </ActionIcon>
          </Tooltip>
        )}
        {run && hiddenCount > 0 && (
          <Button size="compact-xs" variant="subtle" color="gray" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Hide bookkeeping" : `+${hiddenCount} bookkeeping`}
          </Button>
        )}
      </div>
      <ScrollArea
        style={{ flex: 1 }}
        viewportRef={viewport}
        type="hover"
        onScrollPositionChange={({ y }) => {
          const el = viewport.current;
          if (el) stick.current = el.scrollHeight - y - el.clientHeight < 40;
        }}
      >
        {!run ? (
          <Stack gap="lg" p="lg" pt={40}>
            <div>
              <Group gap={8} mb={6}>
                <IconBolt size={18} color="var(--mantine-color-indigo-6)" />
                <Text fw={650} size="lg">
                  What can I do for you?
                </Text>
              </Group>
              <Text size="sm" c="var(--app-text-3)" lh={1.55}>
                Ask anything. I can search the web, run commands and edit code in your working folder, and
                test a site you name: I explore it in the browser, run cases with evidence and hand the
                browser to you for codes and CAPTCHAs. The mode decides what I may do without asking.
              </Text>
            </div>
            <Stack gap={6}>
              <div className="eyebrow">Try</div>
              {SUGGESTIONS.map((s) => (
                <UnstyledButton
                  key={s.text}
                  onClick={() => setGoal(s.text)}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    border: "1px solid var(--app-border)",
                    background: "var(--app-surface)",
                  }}
                >
                  <Group gap={10} wrap="nowrap">
                    <s.icon size={16} stroke={1.8} color="var(--app-text-3)" />
                    <Text size="sm">{s.text}</Text>
                  </Group>
                </UnstyledButton>
              ))}
            </Stack>
          </Stack>
        ) : (
          <div style={{ padding: "8px 8px 12px" }}>
            {items.map((item) =>
              item.kind === "tool" ? (
                <ToolRow key={item.stepId} item={item} />
              ) : item.kind === "message" ? (
                <Message
                  key={`m${item.at}-${item.text.length}`}
                  role={item.role}
                  text={item.text}
                  attachments={item.attachments}
                  agent={item.agent}
                />
              ) : item.kind === "event" && item.event === "report_generated" ? (
                <ReportCard key={`r${item.at}`} runId={run.runId} />
              ) : (
                <EventLine key={`e${item.at}-${item.event}`} event={item.event} payload={item.payload} />
              ),
            )}
          </div>
        )}
      </ScrollArea>
      <div style={{ padding: 10, borderTop: "1px solid var(--app-border)" }}>
        {active && run.userInput?.kind === "credentials" && (
          <CredentialsForm runId={run.runId} prompt={run.userInput.prompt} />
        )}
        {error && (
          <Text size="xs" c="red" mb={6} data-testid="start-error">
            {error}
          </Text>
        )}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the paperclip button is the accessible way to attach. */}
        <div
          data-testid="composer"
          data-dragging={dragging || undefined}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            setDragging(false);
            e.preventDefault();
            attachLocal([...e.dataTransfer.files]);
          }}
          style={{
            border: `1px ${dragging ? "dashed var(--mantine-color-indigo-5)" : "solid var(--app-border-strong)"}`,
            borderRadius: 12,
            background: "var(--app-surface)",
            padding: "6px 6px 4px 4px",
          }}
        >
          <AttachmentChips
            files={files}
            docs={docs}
            onRemoveFile={(f) => {
              setFiles((cur) => cur.filter((x) => x.token !== f.token));
              void call("attachments:discard", { token: f.token });
            }}
            onRemoveDoc={(d) => {
              setDocs((cur) => cur.filter((x) => x.id !== d.id));
              setGoal(goal.replace(`@${d.title} `, "").replace(`@${d.title}`, ""));
            }}
          />
          <div style={{ display: "flex", alignItems: "flex-end", gap: 6 }}>
            <Combobox
              store={mentions.combobox}
              onOptionSubmit={mentions.choose}
              position="top-start"
              width={320}
              withinPortal
            >
              <Combobox.Target>
                <Textarea
                  ref={input}
                  aria-label="Goal"
                  placeholder={
                    waiting
                      ? "Reply to the agent, or paste the one-time code…"
                      : active
                        ? "Add to the task while the agent works…"
                        : run
                          ? "Ask a follow-up in this chat…"
                          : "Describe what to test, with the site's address… (@ to mention a file)"
                  }
                  value={goal}
                  maxLength={MAX_GOAL_LENGTH}
                  onChange={(e) => {
                    setGoal(e.currentTarget.value);
                    mentions.update(e.currentTarget.value, e.currentTarget.selectionStart);
                  }}
                  onPaste={(e) => {
                    const pasted = [...e.clipboardData.files];
                    if (!pasted.length) return;
                    e.preventDefault();
                    attachLocal(pasted);
                  }}
                  onKeyDown={(e) => {
                    if (mentions.onKeyDown(e)) return;
                    if (e.key === "Tab" && e.shiftKey) {
                      e.preventDefault();
                      cycle();
                      return;
                    }
                    // Enter sends, Shift+Enter adds a line (not while an input method is composing).
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void start();
                    }
                  }}
                  autosize
                  minRows={1}
                  maxRows={12}
                  variant="unstyled"
                  style={{ flex: 1 }}
                  styles={{ input: { padding: "4px 8px", fontSize: 14 } }}
                />
              </Combobox.Target>
              {mentions.dropdown}
            </Combobox>
            {active && goal.trim().length < minLength ? (
              <Tooltip label="Stop the run. Unfinished cases are recorded as not tested.">
                <ActionIcon
                  size={32}
                  radius="xl"
                  variant="light"
                  color="red"
                  aria-label="Cancel run"
                  onClick={() => call("runs:cancel", { runId: run.runId })}
                >
                  <IconPlayerStop size={16} />
                </ActionIcon>
              </Tooltip>
            ) : (
              <Tooltip
                label={
                  <>
                    {active ? "Send to the agent" : run ? "Send follow-up" : "Start run"} <Kbd>Enter</Kbd> ·
                    new line <Kbd>⇧</Kbd> <Kbd>Enter</Kbd>
                  </>
                }
              >
                <ActionIcon
                  size={32}
                  radius="xl"
                  variant="filled"
                  aria-label={active ? "Send message" : run ? "Send follow-up" : "Start run"}
                  loading={busy}
                  disabled={goal.trim().length < minLength}
                  onClick={() => start()}
                >
                  <IconArrowUp size={17} stroke={2.4} />
                </ActionIcon>
              </Tooltip>
            )}
          </div>
          <Group gap={4} pl={4} pt={2}>
            <AttachButton onPicked={attach} />
            <ModeMenu />
            <AgentsMenu disabled={active} />
            <ScreenshotToggle disabled={active} />
            <WorkspaceMenu />
            <ErrorBoundary label="Model menu">
              <ModelMenu disabled={active} onManage={onManageModels} />
            </ErrorBoundary>
            <div style={{ flex: 1 }} />
            {goal.length > MAX_GOAL_LENGTH * 0.8 && (
              <Text size="xs" c={goal.length >= MAX_GOAL_LENGTH ? "red" : "var(--app-text-3)"} pr={6}>
                {goal.length.toLocaleString()} / {MAX_GOAL_LENGTH.toLocaleString()}
              </Text>
            )}
            <VoiceDictation
              onText={(text) => {
                // Dictation adds to what is typed; the user reviews it before sending.
                setGoal((cur) =>
                  (cur.trim() ? `${cur.replace(/\s+$/, "")} ${text}` : text).slice(0, MAX_GOAL_LENGTH),
                );
                input.current?.focus();
              }}
            />
          </Group>
        </div>
      </div>
    </div>
  );
}
