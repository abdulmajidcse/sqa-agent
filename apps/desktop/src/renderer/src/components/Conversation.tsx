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
import {
  IconArrowUp,
  IconBolt,
  IconClipboardCheck,
  IconPaperclip,
  IconPlayerStop,
  IconRoute,
  IconShieldLock,
  IconSparkles,
} from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MAX_ATTACHMENTS, MAX_GOAL_LENGTH } from "../../../shared/channels";
import { call } from "../api";
import { type FeedItem, useStore } from "../store";
import {
  AttachButton,
  AttachmentChips,
  addFiles,
  type MentionedDoc,
  notifyAttachError,
  type PickedFile,
  useMentions,
} from "./Attachments";
import { ErrorBoundary } from "./ErrorBoundary";
import { ModelMenu } from "./ModelMenu";
import { duration, GROUP_COLOR, STATE_LABEL, toolMeta } from "./ui";

const SUGGESTIONS = [
  { icon: IconShieldLock, text: "Test the complete login flow and give me a report." },
  { icon: IconRoute, text: "Discover and test the order flow." },
  { icon: IconClipboardCheck, text: "Smoke-test the main pages and report any console or network errors." },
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

function Message({ role, text, attachments }: { role: string; text: string; attachments?: string[] }) {
  if (role === "user")
    return (
      <Stack gap={4} align="flex-end" my={6} className="rise">
        <div
          className="selectable"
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
      <Text size="sm" className="selectable" style={{ whiteSpace: "pre-wrap" }} lh={1.5}>
        {text}
      </Text>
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
  onManageModels,
}: {
  onStart: (goal: string, extra?: StartExtras) => Promise<void>;
  onManageModels: () => void;
}) {
  const run = useStore((s) => s.run);
  const environments = useStore((s) => s.environments);
  const projectId = useStore((s) => s.projectId);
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

  const start = async (text = goal) => {
    if (text.trim().length < 3 || active) return;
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
            {STATE_LABEL[run.state] ?? run.state}
          </Badge>
        )}
        <div style={{ flex: 1 }} />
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
                  What should I test?
                </Text>
              </Group>
              <Text size="sm" c="var(--app-text-3)" lh={1.55}>
                I explore your app in the browser, plan cases, run them with evidence, ask before anything
                risky, and hand the browser to you for codes and CAPTCHAs.
              </Text>
            </div>
            <Stack gap={6}>
              <div className="eyebrow">Try</div>
              {SUGGESTIONS.map((s) => (
                <UnstyledButton
                  key={s.text}
                  onClick={() => setGoal(s.text)}
                  disabled={!environments.length}
                  style={{
                    padding: "10px 12px",
                    borderRadius: 10,
                    border: "1px solid var(--app-border)",
                    background: "var(--app-surface)",
                    opacity: environments.length ? 1 : 0.5,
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
                />
              ) : (
                <EventLine key={`e${item.at}-${item.event}`} event={item.event} payload={item.payload} />
              ),
            )}
          </div>
        )}
      </ScrollArea>
      <div style={{ padding: 10, borderTop: "1px solid var(--app-border)" }}>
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
            if (active || !environments.length || !e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            setDragging(false);
            if (active || !environments.length) return;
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
                    active
                      ? "The agent is working…"
                      : environments.length
                        ? "Describe what to test… (@ to mention a project document)"
                        : projectId
                          ? "Add a target URL to the project first"
                          : "Create a project first"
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
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void start();
                    }
                  }}
                  autosize
                  minRows={1}
                  maxRows={12}
                  disabled={active || !environments.length}
                  variant="unstyled"
                  style={{ flex: 1 }}
                  styles={{ input: { padding: "4px 8px", fontSize: 14 } }}
                />
              </Combobox.Target>
              {mentions.dropdown}
            </Combobox>
            {active ? (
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
                    Start run <Kbd>⌘</Kbd> <Kbd>Enter</Kbd>
                  </>
                }
              >
                <ActionIcon
                  size={32}
                  radius="xl"
                  variant="filled"
                  aria-label="Start run"
                  loading={busy}
                  disabled={goal.trim().length < 3 || !environments.length}
                  onClick={() => start()}
                >
                  <IconArrowUp size={17} stroke={2.4} />
                </ActionIcon>
              </Tooltip>
            )}
          </div>
          <Group gap={4} pl={4} pt={2}>
            <AttachButton disabled={active || !environments.length} onPicked={attach} />
            <ErrorBoundary label="Model menu">
              <ModelMenu disabled={active} onManage={onManageModels} />
            </ErrorBoundary>
            <div style={{ flex: 1 }} />
            {goal.length > MAX_GOAL_LENGTH * 0.8 && (
              <Text size="xs" c={goal.length >= MAX_GOAL_LENGTH ? "red" : "var(--app-text-3)"} pr={6}>
                {goal.length.toLocaleString()} / {MAX_GOAL_LENGTH.toLocaleString()}
              </Text>
            )}
          </Group>
        </div>
      </div>
    </div>
  );
}
