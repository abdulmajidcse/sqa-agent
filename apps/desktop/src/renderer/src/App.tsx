import { ActionIcon, Group, Kbd, Splitter, Text, Tooltip } from "@mantine/core";
import { useHotkeys, useLocalStorage } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconSettings,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { call, onRunUpdate } from "./api";
import { AppMark } from "./components/AppMark";
import { ApprovalDialog } from "./components/ApprovalDialog";
import { BrowserPane } from "./components/BrowserPane";
import { Conversation, type StartExtras } from "./components/Conversation";
import { Knowledge } from "./components/Knowledge";
import { RunPanels } from "./components/RunPanels";
import { Settings } from "./components/Settings";
import { ProjectDialog, Sidebar } from "./components/Sidebar";
import { EnvBadge, STATE_LABEL } from "./components/ui";
import { type Provider, useStore } from "./store";

const isMac = navigator.userAgent.includes("Mac");

function TitleBar({
  sidebar,
  onToggleSidebar,
  onSettings,
}: {
  sidebar: boolean;
  onToggleSidebar: () => void;
  onSettings: () => void;
}) {
  const { projects, projectId, environments, run } = useStore();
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
            {STATE_LABEL[run.state] ?? run.state}
          </Text>
        </Group>
      )}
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

export function App() {
  const { run, projectId, projects, environments, set, startLive, apply } = useStore();
  const currentProject = projects.find((p) => p.id === projectId);
  const [settings, setSettings] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [editProject, setEditProject] = useState(false);
  const [knowledge, setKnowledge] = useState(false);
  const [sidebar, setSidebar] = useLocalStorage({ key: "sqa.sidebar", defaultValue: true });
  const drawerOpen = useStore((s) => !!s.selectedCaseId);
  const lastState = useRef<string | null>(null);

  useEffect(() => onRunUpdate((id, u) => apply(id, u)), [apply]);
  useEffect(() => {
    call<Provider[]>("providers:list").then((p) => set({ providers: p }));
  }, [set]);

  // Tell the user when a run ends, and when it needs them.
  useEffect(() => {
    if (!run) return;
    const key = `${run.runId}:${run.finished ? "done" : run.state}`;
    if (lastState.current === key) return;
    lastState.current = key;
    if (run.finished)
      notifications.show({
        title:
          run.state === "COMPLETED"
            ? "Run completed"
            : run.state === "CANCELLED"
              ? "Run cancelled"
              : "Run failed",
        message: "Results and reports are ready in the panel below.",
        color: run.state === "COMPLETED" ? "teal" : "red",
      });
  }, [run]);

  useHotkeys([
    ["mod+b", () => setSidebar((v) => !v)],
    ["mod+comma", () => setSettings(true)],
    ["mod+n", () => setNewProject(true)],
  ]);

  const start = async (goal: string, extra: StartExtras = { attachments: [], mentions: [], names: [] }) => {
    const env = environments[0];
    if (!projectId || !env) throw new Error("Create a project with a target URL first.");
    const selection = useStore.getState().selection;
    if (!selection) throw new Error("Add a model provider in Settings first.");
    const r = await call<{ runId: string }>("runs:start", {
      projectId,
      environmentId: env.id,
      providerId: selection.providerId,
      model: selection.model,
      goal,
      ...(extra.attachments.length ? { attachments: extra.attachments } : {}),
      ...(extra.mentions.length ? { mentions: extra.mentions } : {}),
    });
    // The run may already have emitted updates; the store replays them, and the panels re-read stored state.
    startLive(r.runId, goal, extra.names);
  };

  const resume = async (runId: string) => {
    const selection = useStore.getState().selection;
    if (!selection) throw new Error("Add a model provider in Settings first.");
    const r = await call<{ runId: string }>("runs:resume", {
      runId,
      providerId: selection.providerId,
      model: selection.model,
    });
    const goal = (await call<{ goal: string }>("runs:detail", { runId })).goal;
    startLive(r.runId, goal);
  };

  const live = run && !run.finished;
  const obscured =
    newProject || editProject || settings || knowledge || drawerOpen || !!(live && run.approval);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <TitleBar
        sidebar={sidebar}
        onToggleSidebar={() => setSidebar((v) => !v)}
        onSettings={() => setSettings(true)}
      />
      <div style={{ flex: 1, minHeight: 0, display: "flex", gap: 8, padding: "0 8px" }}>
        {sidebar && (
          <div style={{ width: 236, flexShrink: 0, minHeight: 0 }}>
            <Sidebar
              onNewProject={() => setNewProject(true)}
              onEditProject={() => setEditProject(true)}
              onKnowledge={() => setKnowledge(true)}
            />
          </div>
        )}
        <Splitter style={{ flex: 1, minWidth: 0 }} lineSize={8} handleColor="transparent">
          <Splitter.Pane defaultSize={34} min="300px">
            <Conversation onStart={start} onManageModels={() => setSettings(true)} />
          </Splitter.Pane>
          <Splitter.Pane defaultSize={66} min="420px">
            <Splitter orientation="vertical" h="100%" lineSize={8} handleColor="transparent">
              <Splitter.Pane defaultSize={58} min="200px">
                <BrowserPane obscured={obscured} />
              </Splitter.Pane>
              <Splitter.Pane defaultSize={42} min="160px">
                <RunPanels onResume={resume} />
              </Splitter.Pane>
            </Splitter>
          </Splitter.Pane>
        </Splitter>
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
