import {
  ActionIcon,
  Button,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconBook,
  IconFolder,
  IconHistory,
  IconMessagePlus,
  IconMessages,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { NO_PROJECT_ID } from "../../../shared/channels";
import { call } from "../api";
import { type Environment, type Project, useStore } from "../store";
import { EnvBadge, relativeTime, StatusIcon } from "./ui";

interface RunRow {
  id: string;
  goal: string;
  state: string;
  startedAt: string;
}

const errText = (e: unknown) =>
  (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

/**
 * Create, rename or delete a project. A project is just a name: the site comes from the chat (the address in the
 * message or the page open in the browser), the mode from the composer, and sign-in details from the agent asking.
 */
export function ProjectDialog({
  opened,
  onClose,
  editing,
}: {
  opened: boolean;
  onClose: () => void;
  /** The project to edit; omitted to create one. */
  editing?: { project: Project; environment: Environment | undefined };
}) {
  const set = useStore((s) => s.set);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the form whenever the dialog opens.
  useEffect(() => {
    if (!opened) return;
    setName(editing?.project.name ?? "");
    setError(null);
    setConfirmDelete(false);
  }, [opened]);

  const save = async () => {
    setError(null);
    setSaving(true);
    try {
      const displayName = name.trim() || "Untitled project";
      const project = editing
        ? await call<Project>("projects:update", { projectId: editing.project.id, name: displayName })
        : await call<Project>("projects:create", { name: displayName });
      set({ projects: await call<Project[]>("projects:list"), projectId: project.id, viewRunId: null });
      if (!editing)
        notifications.show({
          title: "Project created",
          message: "Tell the agent what to test, with the site's address.",
          color: "teal",
        });
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      const { runIds } = await call<{ runIds: string[] }>("projects:remove", {
        projectId: editing.project.id,
      });
      const projects = await call<Project[]>("projects:list");
      // Its chats are gone with it: drop any loaded ones and leave the chat on screen.
      const chats = Object.fromEntries(
        Object.entries(useStore.getState().chats).filter(([id]) => !runIds.includes(id)),
      );
      useStore.setState({ chats });
      set({ projects, projectId: projects[0]?.id ?? NO_PROJECT_ID, viewRunId: null, environments: [] });
      notifications.show({ title: "Project deleted", message: editing.project.name, color: "gray" });
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={<Text fw={650}>{editing ? "Edit project" : "New project"}</Text>}
      size={420}
    >
      {confirmDelete ? (
        <Stack gap="md">
          <Text size="sm" lh={1.55}>
            Delete <b>{editing?.project.name}</b>? Its chats, reports, evidence, visual baselines, knowledge,
            memories and browser data are removed from this computer. This can't be undone.
          </Text>
          {error && (
            <Text c="red" size="xs">
              {error}
            </Text>
          )}
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={() => setConfirmDelete(false)}>
              Keep project
            </Button>
            <Button color="red" onClick={remove} loading={saving}>
              Delete project
            </Button>
          </Group>
        </Stack>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Stack gap="md">
            <TextInput
              label="Name"
              placeholder="My app"
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
              data-autofocus
            />
            {error && (
              <Text c="red" size="xs">
                {error}
              </Text>
            )}
            <Group justify="space-between" gap="xs">
              {editing ? (
                <Button
                  variant="subtle"
                  color="red"
                  leftSection={<IconTrash size={14} />}
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete project…
                </Button>
              ) : (
                <span />
              )}
              <Group gap="xs">
                <Button variant="default" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" loading={saving}>
                  {editing ? "Save" : "Create project"}
                </Button>
              </Group>
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

/** Projects, the selected project's environment, and its run history. */
export function Sidebar({
  onNewProject,
  onEditProject,
  onKnowledge,
  onOpenRun,
  onNewChat,
}: {
  onNewProject: () => void;
  onEditProject: () => void;
  onKnowledge: () => void;
  onOpenRun: (runId: string) => void;
  onNewChat: () => void;
}) {
  const { projects, projectId, environments, set, chats, viewRunId } = useStore();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [deleting, setDeleting] = useState<RunRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Refresh history whenever a chat starts, continues or ends.
  const finished = Object.values(chats)
    .map((c) => `${c.runId}:${c.finished}`)
    .join();
  const live = new Set(
    Object.values(chats)
      .filter((c) => !c.finished)
      .map((c) => c.runId),
  );

  useEffect(() => {
    call<Project[]>("projects:list").then((p) => set({ projects: p }));
  }, [set]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh history when a run starts or finishes.
  useEffect(() => {
    call<Environment[]>("projects:environments", { projectId }).then((e) => set({ environments: e }));
    call<RunRow[]>("runs:list", { projectId }).then(setRuns);
  }, [projectId, set, finished]);

  const env = environments[0];

  const removeChat = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await call("runs:remove", { runId: deleting.id });
      const { [deleting.id]: _gone, ...chats } = useStore.getState().chats;
      useStore.setState({ chats });
      if (viewRunId === deleting.id) set({ viewRunId: null });
      setRuns((rs) => rs.filter((r) => r.id !== deleting.id));
      setDeleting(null);
    } catch (e) {
      notifications.show({ title: "Could not delete the chat", message: errText(e), color: "red" });
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <Stack gap={0} h="100%">
      <Group justify="space-between" px="sm" pt={8} pb={4}>
        <div className="eyebrow">Projects</div>
        <Tooltip label="New project">
          <ActionIcon size="sm" aria-label="New project" onClick={onNewProject} data-testid="new-project">
            <IconPlus size={15} />
          </ActionIcon>
        </Tooltip>
      </Group>
      <Stack gap={2} px={6}>
        {projects.map((p) => (
          <Group key={p.id} gap={0} wrap="nowrap" className="project-row">
            <UnstyledButton
              className="side-item"
              data-active={p.id === projectId || undefined}
              onClick={() => set({ projectId: p.id, viewRunId: null })}
              style={{ flex: 1, minWidth: 0 }}
            >
              <Group gap={8} wrap="nowrap">
                <IconFolder size={15} stroke={1.8} />
                <Text size="sm" fw={p.id === projectId ? 600 : 450} truncate>
                  {p.name}
                </Text>
              </Group>
            </UnstyledButton>
            {p.id === projectId && (
              <Tooltip label="Edit or delete project">
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="gray"
                  aria-label={`Edit project ${p.name}`}
                  onClick={onEditProject}
                  data-testid="edit-project"
                >
                  <IconPencil size={14} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        ))}
        <UnstyledButton
          data-testid="no-project"
          className="side-item"
          data-active={projectId === NO_PROJECT_ID || undefined}
          onClick={() => set({ projectId: NO_PROJECT_ID, viewRunId: null })}
        >
          <Group gap={8} wrap="nowrap">
            <IconMessages size={15} stroke={1.8} />
            <Text size="sm" fw={projectId === NO_PROJECT_ID ? 600 : 450} truncate>
              No project
            </Text>
          </Group>
        </UnstyledButton>
      </Stack>
      {projectId !== NO_PROJECT_ID && (
        <div className="site-card">
          {env ? (
            <Group justify="space-between" gap={6} wrap="nowrap">
              <Text
                size="xs"
                c="var(--app-text-2)"
                truncate
                className="selectable"
                data-testid="project-site"
              >
                {new URL(env.baseUrl).host}
              </Text>
              <EnvBadge kind={env.kind} size="xs" />
            </Group>
          ) : (
            <Text size="xs" c="var(--app-text-3)" data-testid="project-site">
              No site yet. Name it in your first message.
            </Text>
          )}
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<IconBook size={13} />}
            onClick={onKnowledge}
            mt={4}
            ml={-6}
          >
            Project knowledge
          </Button>
        </div>
      )}
      <Group gap={6} px="sm" pt={12} pb={4}>
        <IconHistory size={13} color="var(--app-text-3)" />
        <div className="eyebrow" style={{ flex: 1 }}>
          Chats
        </div>
        <Tooltip label="New chat (⌘⇧O)">
          <ActionIcon size="sm" aria-label="New chat" data-testid="new-chat" onClick={onNewChat}>
            <IconMessagePlus size={15} />
          </ActionIcon>
        </Tooltip>
      </Group>
      <ScrollArea style={{ flex: 1 }} type="hover">
        <Stack gap={2} px={6} pb={8}>
          {runs.length === 0 && (
            <Text size="xs" c="var(--app-text-3)" px={8}>
              No chats yet.
            </Text>
          )}
          {runs.map((r) => {
            const status = live.has(r.id)
              ? "RUNNING"
              : r.state === "COMPLETED"
                ? "PASS"
                : r.state === "FAILED"
                  ? "FAIL"
                  : r.state === "CANCELLED"
                    ? "NOT_TESTED"
                    : "RUNNING";
            return (
              <div key={r.id} className="chat-row" style={{ position: "relative" }}>
                <UnstyledButton
                  data-testid="chat-item"
                  data-live={live.has(r.id) || undefined}
                  onClick={() => onOpenRun(r.id)}
                  style={{
                    width: "100%",
                    padding: "6px 28px 6px 8px",
                    borderRadius: 8,
                    background: r.id === viewRunId ? "var(--app-surface-2)" : undefined,
                  }}
                >
                  <Group gap={8} wrap="nowrap" align="flex-start">
                    <div style={{ paddingTop: 2 }}>
                      <StatusIcon status={status} size={14} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <Text size="xs" fw={500} lineClamp={2} lh={1.35}>
                        {r.goal}
                      </Text>
                      <Text size="xs" c="var(--app-text-3)">
                        {relativeTime(r.startedAt)} · {r.state.toLowerCase()}
                      </Text>
                    </div>
                  </Group>
                </UnstyledButton>
                {!live.has(r.id) && (
                  <Tooltip label="Delete chat">
                    <ActionIcon
                      className="chat-row-delete"
                      size="sm"
                      variant="subtle"
                      color="gray"
                      aria-label="Delete chat"
                      data-testid="chat-delete"
                      onClick={() => setDeleting(r)}
                      style={{ position: "absolute", top: 6, right: 4 }}
                    >
                      <IconTrash size={13} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </div>
            );
          })}
        </Stack>
      </ScrollArea>
      <Modal
        opened={!!deleting}
        onClose={() => setDeleting(null)}
        title={<Text fw={650}>Delete chat</Text>}
        size={400}
      >
        <Stack gap="md">
          <Text size="sm" lh={1.55} lineClamp={6}>
            Delete <b>{deleting?.goal}</b>? Its messages, steps, evidence and reports are removed from this
            computer. This can't be undone.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={() => setDeleting(null)}>
              Keep chat
            </Button>
            <Button color="red" onClick={removeChat} loading={deleteBusy} data-testid="chat-delete-confirm">
              Delete chat
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}
