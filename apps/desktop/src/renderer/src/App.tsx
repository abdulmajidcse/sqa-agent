import { ActionIcon, Group, Kbd, Splitter, Text, Tooltip } from "@mantine/core";
import { useHotkeys, useLocalStorage } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconBrowser,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconSettings,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { call, onBrowserUpdate, onFocusChat, onRunUpdate } from "./api";
import { AppMark } from "./components/AppMark";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { BrowserPane } from "./components/BrowserPane";
import { Conversation, type StartExtras } from "./components/Conversation";
import { Knowledge } from "./components/Knowledge";
import { RunPanels } from "./components/RunPanels";
import { Settings } from "./components/Settings";
import { ProjectDialog, Sidebar } from "./components/Sidebar";
import { EnvBadge, stateLabel } from "./components/ui";
import {
  type ChatHistory,
  type Environment,
  type LiveRun,
  type Provider,
  rememberBrowserOpen,
  type UserTab,
  useStore,
} from "./store";

const isMac = navigator.userAgent.includes("Mac");

function TitleBar({
  sidebar,
  onToggleSidebar,
  onToggleBrowser,
  onSettings,
}: {
  sidebar: boolean;
  onToggleSidebar: () => void;
  onToggleBrowser: () => void;
  onSettings: () => void;
}) {
  const { projects, projectId, environments, run, chats, browserOpen } = useStore();
  const running = Object.values(chats).filter((c) => !c.finished).length;
  const project = projects.find((p) => p.id === projectId);
  return (
    <div
      className="drag"
      style={{
        height: 44,
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: `0 10px 0 ${isMac ? 84 : 10}px`,
        flexShrink: 0,
      }}
    >
      <Tooltip
        label={
          <>
            {sidebar ? "Hide" : "Show"} sidebar <Kbd size="xs">⌘B</Kbd>
          </>
        }
      >
        <ActionIcon onClick={onToggleSidebar} aria-label="Toggle sidebar">
          {sidebar ? <IconLayoutSidebarLeftCollapse size={17} /> : <IconLayoutSidebarLeftExpand size={17} />}
        </ActionIcon>
      </Tooltip>
      <Group gap={7} wrap="nowrap">
        <AppMark />
        <Text size="sm" fw={650}>
          SQA Agent
        </Text>
      </Group>
      {project && (
        <>
          <Text size="sm" c="var(--app-text-3)">
            /
          </Text>
          <Text size="sm" fw={500} truncate maw={240}>
            {project.name}
          </Text>
          {environments[0] && <EnvBadge kind={environments[0].kind} size="xs" />}
        </>
      )}
      <div style={{ flex: 1 }} />
      {running > 1 && (
        <Text size="xs" c="var(--app-text-3)" data-testid="running-chats">
          {running} chats running
        </Text>
      )}
      {run && !run.finished && (
        <Group gap={6} wrap="nowrap">
          <span
            className="status-dot pulse"
            style={{
              background: run.state.startsWith("WAITING")
                ? "var(--mantine-color-yellow-5)"
                : "var(--mantine-color-indigo-5)",
            }}
          />
          <Text size="xs" c="var(--app-text-2)">
            {stateLabel(run)}
          </Text>
        </Group>
      )}
      <Tooltip
        label={
          <>
            {browserOpen ? "Hide" : "Show"} browser <Kbd size="xs">⇧⌘B</Kbd>
          </>
        }
      >
        <ActionIcon
          onClick={onToggleBrowser}
          aria-label={browserOpen ? "Hide browser" : "Show browser"}
          aria-pressed={browserOpen}
          data-testid="toggle-browser"
          variant={browserOpen ? "light" : "subtle"}
        >
          <IconBrowser size={17} />
        </ActionIcon>
      </Tooltip>
      <Tooltip
        label={
          <>
            Settings <Kbd size="xs">⌘,</Kbd>
          </>
        }
      >
        <ActionIcon onClick={onSettings} aria-label="Settings">
          <IconSettings size={17} />
        </ActionIcon>
      </Tooltip>
    </div>
  );
}

function StatusBar() {
  const { run } = useStore();
  return (
    <Group h={30} px="sm" gap="md" justify="space-between" style={{ flexShrink: 0 }} data-testid="status-bar">
      <Group gap="md">
        <Text size="xs" c="var(--app-text-3)">
          State{" "}
          <b data-testid="agent-state" style={{ color: "var(--app-text)", fontWeight: 600 }}>
            {run?.state ?? "IDLE"}
          </b>
        </Text>
        {run && (
          <Text size="xs" c="var(--app-text-3)" className="tabular">
            {run.usage.steps} steps · {(run.usage.inputTokens + run.usage.outputTokens).toLocaleString()}{" "}
            tokens
          </Text>
        )}
      </Group>
    </Group>
  );
}

/** The default provider's saved model: where every new chat starts. */
function defaultSelection() {
  const { providers } = useStore.getState();
  const p = providers.find((x) => x.isDefault) ?? providers[0];
  return p ? { providerId: p.id, model: p.model } : null;
}

/** The model a chat runs with: its own pick, else the default (when its provider was removed or it never had one). */
function chatSelection(chat: LiveRun | undefined) {
  const { providers } = useStore.getState();
  const own = chat?.selection;
  return own && providers.some((p) => p.id === own.providerId) ? own : defaultSelection();
}

export function App() {
  const { run, chats, projectId, projects, environments, set, startLive, openChat, apply } = useStore();
  const currentProject = projects.find((p) => p.id === projectId);
  const [settings, setSettings] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [editProject, setEditProject] = useState(false);
  const [knowledge, setKnowledge] = useState(false);
  const [sidebar, setSidebar] = useLocalStorage({ key: "sqa.sidebar", defaultValue: true });
  const drawerOpen = useStore((s) => !!s.selectedCaseId);
  const browserOpen = useStore((s) => s.browserOpen);
  const toggleBrowser = () => {
    const open = !useStore.getState().browserOpen;
    set({ browserOpen: open });
    rememberBrowserOpen(open);
  };

  useEffect(() => onRunUpdate((id, u) => apply(id, u)), [apply]);
  // Clicking a system notification brings the app forward on the chat that needs the user.
  // biome-ignore lint/correctness/useExhaustiveDependencies: openRun only uses the store and IPC.
  useEffect(() => onFocusChat((runId) => void openRun(runId)), []);
  // The user's own browser tabs for the project on screen.
  useEffect(
    () =>
      onBrowserUpdate((pid, tabs) => {
        if (pid === useStore.getState().projectId) set({ browserTabs: tabs as UserTab[] });
      }),
    [set],
  );
  useEffect(() => {
    set({ browserTabs: [] });
    call<UserTab[]>("browser:tabs", { projectId }).then((t) => set({ browserTabs: t }));
  }, [projectId, set]);
  useEffect(() => {
    call<Provider[]>("providers:list").then((p) => set({ providers: p }));
  }, [set]);

  // Tell the user when a chat's run ends (including chats running in the background) and when one needs them.
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    for (const c of Object.values(chats)) {
      const key = c.finished ? "done" : c.userInput || c.approval ? "waiting" : "busy";
      const prev = seen.current.get(c.runId);
      seen.current.set(c.runId, key);
      if (prev === key || prev === undefined) continue;
      const other = c.runId !== useStore.getState().viewRunId;
      const title = c.goal.length > 60 ? `${c.goal.slice(0, 60)}…` : c.goal;
      if (key === "done")
        notifications.show({
          title:
            c.state === "COMPLETED"
              ? "Run completed"
              : c.state === "CANCELLED"
                ? "Run cancelled"
                : "Run failed",
          message: other ? title : "The report is in the chat and in the panel below.",
          color: c.state === "COMPLETED" ? "teal" : "red",
        });
      else if (key === "waiting" && other)
        notifications.show({ title: "A chat needs you", message: title, color: "yellow" });
    }
  }, [chats]);

  // Only the chat on screen shows its browser; the others keep running hidden.
  const viewRunId = useStore((s) => s.viewRunId);
  useEffect(() => {
    void call("runs:show", { runId: viewRunId, projectId });
  }, [viewRunId, projectId]);

  useHotkeys([
    ["mod+b", () => setSidebar((v) => !v)],
    ["mod+shift+b", () => toggleBrowser()],
    ["mod+comma", () => setSettings(true)],
    ["mod+n", () => setNewProject(true)],
    ["mod+shift+o", () => newChat()],
  ]);

  const newChat = () => set({ viewRunId: null, selectedCaseId: null });

  /** Opens a chat from history, with its whole conversation. */
  const openRun = async (runId: string) => {
    try {
      openChat(await call<ChatHistory>("runs:chat", { runId }));
    } catch (e) {
      notifications.show({ title: "Could not open the chat", message: (e as Error).message, color: "red" });
    }
  };

  /**
   * The composer's send: a new chat starts a run; a running chat gets the message (an answer, a one-time code, or
   * more instructions); an ended chat continues with it as a follow-up, keeping its history and files.
   */
  const start = async (goal: string, extra: StartExtras = { attachments: [], mentions: [], names: [] }) => {
    const mode = useStore.getState().mode;
    const files = {
      ...(extra.attachments.length ? { attachments: extra.attachments } : {}),
      ...(extra.mentions.length ? { mentions: extra.mentions } : {}),
    };
    const current = useStore.getState().run;
    if (current && !current.finished) {
      const r = await call<{ delivered: string }>("runs:message", {
        runId: current.runId,
        text: goal,
        ...files,
      });
      // A one-time code sent in chat is a secret: the chat shows it masked, like the page field would.
      const shown = r.delivered === "code" ? "•".repeat(Math.min(goal.trim().length, 12)) : goal;
      useStore.setState((st) => {
        const c = st.chats[current.runId];
        if (!c) return st;
        const chat = {
          ...c,
          feed: [
            ...c.feed,
            {
              kind: "message" as const,
              role: "user" as const,
              text: shown,
              at: Date.now(),
              ...(extra.names.length ? { attachments: extra.names } : {}),
            },
          ],
        };
        return { chats: { ...st.chats, [c.runId]: chat }, run: st.viewRunId === c.runId ? chat : st.run };
      });
      return;
    }
    if (current?.finished) {
      const selection = chatSelection(current);
      if (!selection) throw new Error("Add a model provider in Settings first.");
      const r = await call<{ runId: string }>("runs:continue", {
        runId: current.runId,
        providerId: selection.providerId,
        model: selection.model,
        mode,
        agents: current.agents,
        screenshots: useStore.getState().screenshots,
        text: goal,
        ...files,
      });
      startLive(r.runId, goal, extra.names, undefined, selection, current.agents);
      return;
    }
    const selection = useStore.getState().selection;
    if (!selection) throw new Error("Add a model provider in Settings first.");
    // Main picks the site from the address in the goal or the page open in the browser.
    const r = await call<{ runId: string }>("runs:start", {
      projectId,
      providerId: selection.providerId,
      model: selection.model,
      mode,
      agents: useStore.getState().agents,
      screenshots: useStore.getState().screenshots,
      goal,
      ...files,
    });
    // The project's environment may have been created or re-pointed for this run.
    call<Environment[]>("projects:environments", { projectId }).then((e) => set({ environments: e }));
    // The run may already have emitted updates; the store replays them, and the panels re-read stored state.
    startLive(r.runId, goal, extra.names, undefined, selection, useStore.getState().agents);
    // The picks were for this chat; the next new chat starts from the default model and one agent again.
    set({ selection: defaultSelection(), agents: "single" });
  };

  const resume = async (runId: string) => {
    const selection = chatSelection(useStore.getState().chats[runId]);
    if (!selection) throw new Error("Add a model provider in Settings first.");
    const r = await call<{ runId: string }>("runs:resume", {
      runId,
      providerId: selection.providerId,
      model: selection.model,
    });
    const history = await call<ChatHistory>("runs:chat", { runId });
    startLive(r.runId, "", undefined, history, selection);
  };

  const live = run && !run.finished;
  const obscured =
    newProject || editProject || settings || knowledge || drawerOpen || !!(live && run.approval);
  // Without the browser, the right side holds the run's cases and evidence; a new chat gives the conversation it all.
  const side = browserOpen || !!run;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <TitleBar
        sidebar={sidebar}
        onToggleSidebar={() => setSidebar((v) => !v)}
        onToggleBrowser={toggleBrowser}
        onSettings={() => setSettings(true)}
      />
      <div style={{ flex: 1, minHeight: 0, display: "flex", gap: 8, padding: "0 8px" }}>
        {sidebar && (
          <div style={{ width: 236, flexShrink: 0, minHeight: 0 }}>
            <Sidebar
              onNewProject={() => setNewProject(true)}
              onEditProject={() => setEditProject(true)}
              onKnowledge={() => setKnowledge(true)}
              onOpenRun={openRun}
              onNewChat={newChat}
            />
          </div>
        )}
        {side ? (
          <Splitter
            key={browserOpen ? "browser" : "panels"}
            style={{ flex: 1, minWidth: 0 }}
            lineSize={8}
            handleColor="transparent"
          >
            <Splitter.Pane defaultSize={browserOpen ? 34 : 50} min="300px">
              <Conversation onStart={start} onNewChat={newChat} onManageModels={() => setSettings(true)} />
            </Splitter.Pane>
            <Splitter.Pane defaultSize={browserOpen ? 66 : 50} min={browserOpen ? "420px" : "320px"}>
              {browserOpen ? (
                <Splitter orientation="vertical" h="100%" lineSize={8} handleColor="transparent">
                  <Splitter.Pane defaultSize={58} min="200px">
                    <BrowserPane obscured={obscured} />
                  </Splitter.Pane>
                  <Splitter.Pane defaultSize={42} min="160px">
                    <RunPanels onResume={resume} />
                  </Splitter.Pane>
                </Splitter>
              ) : (
                <RunPanels onResume={resume} />
              )}
            </Splitter.Pane>
          </Splitter>
        ) : (
          <div style={{ flex: 1, minWidth: 0, display: "flex", justifyContent: "center" }}>
            <div style={{ width: "100%", maxWidth: 860, minHeight: 0 }}>
              <Conversation onStart={start} onNewChat={newChat} onManageModels={() => setSettings(true)} />
            </div>
          </div>
        )}
      </div>
      <StatusBar />
      <ApprovalDialog />
      <Settings opened={settings} onClose={() => setSettings(false)} />
      <ProjectDialog opened={newProject} onClose={() => setNewProject(false)} />
      <ProjectDialog
        opened={editProject}
        onClose={() => setEditProject(false)}
        editing={currentProject ? { project: currentProject, environment: environments[0] } : undefined}
      />
      <Knowledge opened={knowledge} onClose={() => setKnowledge(false)} />
    </div>
  );
}
