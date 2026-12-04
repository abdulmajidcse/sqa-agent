import {
  ActionIcon,
  Button,
  Checkbox,
  Group,
  Modal,
  PasswordInput,
  ScrollArea,
  SegmentedControl,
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
  IconKey,
  IconPencil,
  IconPlus,
  IconTrash,
  IconWorld,
} from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { call } from "../api";
import { type Environment, type Project, useStore } from "../store";
import { EnvBadge, relativeTime, StatusIcon } from "./ui";

interface RunRow {
  id: string;
  goal: string;
  state: string;
  startedAt: string;
}

/** Guesses the environment from the URL so the default is safe; the user can only make it stricter in policy. */
function guessKind(url: string) {
  try {
    const h = new URL(url).hostname;
    if (h === "localhost" || h === "127.0.0.1" || h.endsWith(".local") || h.endsWith(".test")) return "local";
    if (/(^|[.-])(staging|stage|stg)([.-]|$)/.test(h)) return "staging";
    if (/(^|[.-])(test|qa|dev|uat)([.-]|$)/.test(h)) return "test";
    return "production";
  } catch {
    return "unknown";
  }
}

const errText = (e: unknown) =>
  (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

export const ACTION_MODES = [
  {
    value: "auto",
    label: "Automatic",
    help: "Decided by the environment: production is read-only with approvals for exports; other environments may change test data and ask before deleting.",
  },
  {
    value: "read_only",
    label: "Read-only",
    help: "The agent only reads, navigates, types and signs in. Creating, changing, uploading and deleting are blocked; downloads ask first.",
  },
  {
    value: "ask",
    label: "Ask first",
    help: "Every change, upload, download and deletion waits for your approval.",
  },
  {
    value: "full",
    label: "Full access",
    help: "Changes run without asking. Deleting and other irreversible actions still ask first.",
  },
] as const;

/**
 * Create or edit a project. Only the name is required; the target URL and the test account can be added later, and a
 * run can't start until the project has a URL. Secret values go straight to the OS-encrypted store.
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
  const [baseUrl, setBaseUrl] = useState("");
  const [kind, setKind] = useState<string>("local");
  const [touchedKind, setTouchedKind] = useState(false);
  const [mode, setMode] = useState<string>("auto");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [clearAccount, setClearAccount] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const env = editing?.environment;
  const hasAccount = !!env && Object.keys(env.credentialRefs).length > 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the form whenever the dialog opens.
  useEffect(() => {
    if (!opened) return;
    setName(editing?.project.name ?? "");
    setBaseUrl(env?.baseUrl ?? "");
    setKind(env?.kind ?? "local");
    setTouchedKind(!!env);
    setMode(env?.actionMode ?? "auto");
    setUsername("");
    setPassword("");
    setClearAccount(false);
    setError(null);
    setConfirmDelete(false);
  }, [opened]);

  let host = "";
  try {
    host = baseUrl ? new URL(baseUrl).hostname : "";
  } catch {}
  const urlInvalid = !!baseUrl && !host;

  useEffect(() => {
    if (!touchedKind && host) setKind(guessKind(baseUrl));
  }, [baseUrl, host, touchedKind]);

  const refresh = async (projectId: string | null) =>
    set({ projects: await call<Project[]>("projects:list"), projectId, viewRunId: null });

  const save = async () => {
    setError(null);
    setSaving(true);
    try {
      const displayName = name.trim() || host || "Untitled project";
      const project = editing
        ? await call<Project>("projects:update", { projectId: editing.project.id, name: displayName })
        : await call<Project>("projects:create", { name: displayName });
      const credentials = {
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
      };
      if (env) {
        await call("environments:update", {
          projectId: project.id,
          environmentId: env.id,
          ...(host ? { baseUrl, kind: kind as never } : {}),
          actionMode: mode as never,
          ...(clearAccount ? { clearCredentials: true } : {}),
          ...(Object.keys(credentials).length ? { credentials } : {}),
        });
      } else if (host) {
        const refs: Record<string, string> = {};
        for (const [k, v] of Object.entries(credentials)) {
          refs[k] = `${project.id}.${k}`;
          await call("secrets:set", { ref: refs[k], value: v });
        }
        await call("environments:add", {
          projectId: project.id,
          name: kind === "production" ? "Production" : "Default",
          baseUrl,
          kind: kind as never,
          allowedDomains: [host],
          credentialRefs: refs,
          qaRecordPrefixes: ["QA-AUTO"],
          actionMode: mode as never,
        });
      }
      setUsername("");
      setPassword("");
      await refresh(project.id);
      if (editing) {
        const e = await call<Environment[]>("projects:environments", { projectId: project.id });
        set({ environments: e });
      }
      notifications.show({
        title: editing ? "Project saved" : "Project created",
        message: host
          ? `${displayName} is ready to test.`
          : `${displayName}: add a target URL to start testing.`,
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
      await call("projects:remove", { projectId: editing.project.id });
      const projects = await call<Project[]>("projects:list");
      set({ projects, projectId: projects[0]?.id ?? null, viewRunId: null, environments: [], run: null });
      notifications.show({ title: "Project deleted", message: editing.project.name, color: "gray" });
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const modeHelp = ACTION_MODES.find((m) => m.value === mode)?.help;

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={<Text fw={650}>{editing ? "Edit project" : "New project"}</Text>}
      size={500}
    >
      {confirmDelete ? (
        <Stack gap="md">
          <Text size="sm">
            Delete <b>{editing?.project.name}</b>? Its runs, reports, evidence, visual baselines, knowledge,
            memories and stored test account are removed from this computer. This can't be undone.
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
        <Stack gap="md">
          <TextInput
            label="Name"
            placeholder={host || "My app"}
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            data-autofocus
          />
          <TextInput
            label="Target URL"
            description="Optional now; needed before a run. The agent may only navigate within this host."
            placeholder="https://app.example.com/"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.currentTarget.value)}
            leftSection={<IconWorld size={15} />}
            error={urlInvalid ? "Enter a full URL, e.g. https://app.example.com/" : undefined}
          />
          {host && (
            <div>
              <Text size="sm" fw={500} mb={4}>
                Environment
              </Text>
              <SegmentedControl
                fullWidth
                size="sm"
                aria-label="Environment"
                value={kind}
                onChange={(v) => {
                  setKind(v);
                  setTouchedKind(true);
                }}
                data={[
                  { value: "local", label: "Local" },
                  { value: "test", label: "Test" },
                  { value: "staging", label: "Staging" },
                  { value: "production", label: "Production" },
                ]}
              />
              <Text size="xs" c="var(--app-text-3)" mt={6}>
                Public hosts are always treated as production, whatever you choose here.
              </Text>
            </div>
          )}
          <div>
            <Text size="sm" fw={500} mb={4}>
              What may the agent do?
            </Text>
            <SegmentedControl
              fullWidth
              size="sm"
              aria-label="Allowed actions"
              value={mode}
              onChange={setMode}
              data={ACTION_MODES.map((m) => ({ value: m.value, label: m.label }))}
            />
            <Text
              size="xs"
              c={mode === "full" ? "orange.8" : "var(--app-text-3)"}
              mt={6}
              data-testid="mode-help"
            >
              {modeHelp}
            </Text>
          </div>
          <div>
            <Group gap={6} mb={4}>
              <IconKey size={14} color="var(--app-text-3)" />
              <Text size="sm" fw={500}>
                Test account
              </Text>
              <Text size="xs" c="var(--app-text-3)">
                optional · stored with OS encryption, never shown to the model
              </Text>
            </Group>
            <Group grow gap="xs">
              <TextInput
                aria-label="Test account username (optional)"
                placeholder={hasAccount ? "Unchanged" : "Username or email"}
                value={username}
                onChange={(e) => setUsername(e.currentTarget.value)}
                autoComplete="off"
                disabled={!host || clearAccount}
              />
              <PasswordInput
                aria-label="Test account password (optional)"
                placeholder={hasAccount ? "Unchanged" : "Password"}
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                autoComplete="off"
                disabled={!host || clearAccount}
              />
            </Group>
            {hasAccount && (
              <Checkbox
                mt={8}
                size="xs"
                label="Remove the stored test account"
                checked={clearAccount}
                onChange={(e) => setClearAccount(e.currentTarget.checked)}
              />
            )}
            {!host && (
              <Text size="xs" c="var(--app-text-3)" mt={4}>
                Add a target URL to store a test account.
              </Text>
            )}
          </div>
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
              <Button onClick={save} disabled={urlInvalid} loading={saving}>
                {editing ? "Save project" : "Create project"}
              </Button>
            </Group>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

/** Projects, the selected project's environment, and its run history. */
export function Sidebar({
  onNewProject,
  onEditProject,
  onKnowledge,
}: {
  onNewProject: () => void;
  onEditProject: () => void;
  onKnowledge: () => void;
}) {
  const { projects, projectId, environments, set, run, viewRunId } = useStore();
  const [runs, setRuns] = useState<RunRow[]>([]);
  const finished = run?.finished;

  useEffect(() => {
    call<Project[]>("projects:list").then((p) =>
      set({ projects: p, projectId: useStore.getState().projectId ?? p[0]?.id ?? null }),
    );
  }, [set]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh history when a run starts or finishes.
  useEffect(() => {
    if (!projectId) return;
    call<Environment[]>("projects:environments", { projectId }).then((e) => set({ environments: e }));
    call<RunRow[]>("runs:list", { projectId }).then(setRuns);
  }, [projectId, set, finished, run?.runId]);

  const env = environments[0];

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
              onClick={() => set({ projectId: p.id, viewRunId: null })}
              style={{
                flex: 1,
                minWidth: 0,
                padding: "6px 8px",
                borderRadius: 8,
                background: p.id === projectId ? "var(--app-accent-soft)" : undefined,
                color: p.id === projectId ? "var(--mantine-color-indigo-7)" : undefined,
              }}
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
        {projects.length === 0 && (
          <Button variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={onNewProject} m={4}>
            Create your first project
          </Button>
        )}
      </Stack>
      {projectId && !env && (
        <div
          style={{
            margin: "10px 10px 4px",
            padding: 10,
            borderRadius: 10,
            border: "1px dashed var(--app-border-strong)",
          }}
          data-testid="no-target"
        >
          <Text size="xs" c="var(--app-text-2)">
            No target URL yet.
          </Text>
          <Button size="compact-xs" variant="light" mt={6} onClick={onEditProject}>
            Add target URL
          </Button>
        </div>
      )}
      {env && (
        <div
          style={{
            margin: "10px 10px 4px",
            padding: 10,
            borderRadius: 10,
            border: "1px solid var(--app-border)",
            background: "var(--app-surface)",
          }}
        >
          <Group justify="space-between" mb={4} wrap="nowrap">
            <Text size="xs" fw={600} c="var(--app-text-2)">
              {env.name}
            </Text>
            <EnvBadge kind={env.kind} size="xs" />
          </Group>
          <Text size="xs" c="var(--app-text-3)" truncate className="selectable">
            {env.baseUrl}
          </Text>
          <Text size="xs" c="var(--app-text-3)" mt={2}>
            {Object.keys(env.credentialRefs).length ? "Test account stored" : "No test account"} ·{" "}
            <span data-testid="action-mode">
              {ACTION_MODES.find((m) => m.value === (env.actionMode ?? "auto"))?.label ?? "Automatic"}
            </span>
          </Text>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<IconBook size={13} />}
            onClick={onKnowledge}
            mt={6}
            ml={-6}
          >
            Project knowledge
          </Button>
        </div>
      )}
      <Group gap={6} px="sm" pt={12} pb={4}>
        <IconHistory size={13} color="var(--app-text-3)" />
        <div className="eyebrow">Runs</div>
      </Group>
      <ScrollArea style={{ flex: 1 }} type="hover">
        <Stack gap={2} px={6} pb={8}>
          {runs.length === 0 && projectId && (
            <Text size="xs" c="var(--app-text-3)" px={8}>
              No runs yet.
            </Text>
          )}
          {runs.map((r) => {
            const status =
              r.state === "COMPLETED"
                ? "PASS"
                : r.state === "FAILED"
                  ? "FAIL"
                  : r.state === "CANCELLED"
                    ? "NOT_TESTED"
                    : "RUNNING";
            return (
              <UnstyledButton
                key={r.id}
                onClick={() => set({ viewRunId: r.id, selectedCaseId: null })}
                style={{
                  padding: "6px 8px",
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
            );
          })}
        </Stack>
      </ScrollArea>
    </Stack>
  );
}
