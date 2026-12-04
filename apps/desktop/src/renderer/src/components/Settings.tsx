import {
  ActionIcon,
  Autocomplete,
  Badge,
  Button,
  Card,
  Group,
  Modal,
  PasswordInput,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Switch,
  Tabs,
  Text,
  Textarea,
  TextInput,
  UnstyledButton,
  useMantineColorScheme,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconCheck,
  IconCpu,
  IconDeviceDesktop,
  IconMoon,
  IconPalette,
  IconPlugConnected,
  IconRefresh,
  IconSun,
  IconTool,
  IconTrash,
} from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { call } from "../api";
import { type Provider, useStore } from "../store";
import { ErrorBoundary } from "./ErrorBoundary";

interface Preset {
  label: string;
  type: string;
  baseUrl: string | null;
  model: string;
  note: string;
}

const errText = (e: unknown) =>
  (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

interface ModelListing {
  models: { id: string; label: string }[];
  source: "provider" | "suggested";
  error?: string;
}

/**
 * Model picker: lists the provider's models in a searchable dropdown, and accepts any typed name, for models the
 * provider doesn't list (gateway aliases, fine-tunes, new releases). The key typed in the form is used for the lookup
 * only; it is not stored by this call.
 */
function ModelPicker({
  value,
  onChange,
  type,
  baseUrl,
  apiKey,
  providerId,
}: {
  value: string;
  onChange: (v: string) => void;
  type: string;
  baseUrl: string;
  apiKey: string;
  /** A saved provider: its stored key is used unless a new one was typed. */
  providerId?: string | null;
}) {
  const [listing, setListing] = useState<ModelListing | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      let url: string | null = null;
      try {
        url = baseUrl ? new URL(baseUrl).toString() : null;
      } catch {}
      setListing(
        await call<ModelListing>("providers:models", {
          ...(providerId ? { id: providerId } : {}),
          type: type as never,
          baseUrl: url,
          ...(apiKey ? { apiKey } : {}),
        }),
      );
    } catch (e) {
      setListing({ models: [], source: "suggested", error: errText(e) });
    } finally {
      setLoading(false);
    }
  };
  // Look the list up when the provider or endpoint changes, not on every keystroke of the key.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch on type/base URL only.
  useEffect(() => {
    const t = setTimeout(load, 400);
    return () => clearTimeout(t);
  }, [type, baseUrl, providerId]);

  // One option per id: Mantine throws on duplicate values, and some gateways list a model twice.
  // Options are the ids, so picking one fills the field with the id; names are only shown in the dropdown.
  const labels = new Map((listing?.models ?? []).map((m) => [m.id, m.label]));
  const options = [...labels.keys()];
  const known = labels.has(value);
  const description = !listing
    ? "Loading models…"
    : listing.source === "provider"
      ? `${listing.models.length} models from the provider. Type a name if yours isn't listed.`
      : listing.error
        ? `Couldn't list models (${listing.error}). Pick a suggestion or type the model name.`
        : "Pick a model or type its name.";

  return (
    <Autocomplete
      label="Model"
      required
      placeholder="Choose or type a model name"
      value={value}
      onChange={onChange}
      data={options}
      renderOption={({ option }) => {
        const label = labels.get(option.value);
        return label && label !== option.value ? `${label} (${option.value})` : option.value;
      }}
      limit={200}
      maxDropdownHeight={280}
      comboboxProps={{ withinPortal: true }}
      description={
        <span data-testid="model-source">
          {description}
          {value && listing && !known ? " Using a model name that isn't in the list." : ""}
        </span>
      }
      rightSection={
        <ActionIcon
          variant="subtle"
          color="gray"
          size="sm"
          aria-label="Reload models"
          loading={loading}
          onClick={() => void load()}
        >
          <IconRefresh size={14} />
        </ActionIcon>
      }
      data-testid="model-picker"
    />
  );
}

function Providers() {
  const { providers, set } = useStore();
  const [presets, setPresets] = useState<Preset[]>([]);
  const [preset, setPreset] = useState<Preset | null>(null);
  /** The saved provider being edited; its stored key is kept unless a new one is typed. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingKeyRef, setEditingKeyRef] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [testing, setTesting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The provider whose delete is waiting for confirmation. */
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    call<Preset[]>("providers:presets").then(setPresets);
    call<Provider[]>("providers:list").then((p) => set({ providers: p }));
  }, [set]);

  const pick = (p: Preset) => {
    setEditingId(null);
    setEditingKeyRef(null);
    setPreset(p);
    setName(p.label);
    setBaseUrl(p.baseUrl ?? "");
    setModel(p.model);
    setApiKey("");
  };

  const edit = (p: Provider) => {
    setEditingId(p.id);
    setEditingKeyRef(p.apiKeyRef);
    setPreset({ label: p.displayName, type: p.type, baseUrl: p.baseUrl, model: p.model, note: "" });
    setName(p.displayName);
    setBaseUrl(p.baseUrl ?? "");
    setModel(p.model);
    setApiKey("");
  };

  const save = async () => {
    if (!preset) return;
    setSaving(true);
    try {
      let apiKeyRef: string | null = editingKeyRef;
      if (apiKey) {
        apiKeyRef = `provider.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.key`;
        await call("secrets:set", { ref: apiKeyRef, value: apiKey });
        setApiKey("");
      }
      await call("providers:save", {
        ...(editingId ? { id: editingId } : {}),
        displayName: name,
        type: preset.type as never,
        baseUrl: baseUrl || null,
        model,
        apiKeyRef,
      });
      set({ providers: await call<Provider[]>("providers:list") });
      notifications.show({ title: "Provider saved", message: `${name} · ${model}`, color: "teal" });
      setPreset(null);
      setEditingId(null);
    } catch (e) {
      notifications.show({ title: "Could not save", message: errText(e), color: "red" });
    } finally {
      setSaving(false);
    }
  };

  const remove = async (p: Provider) => {
    try {
      await call("providers:remove", { id: p.id });
      const { selection } = useStore.getState();
      set({
        providers: await call<Provider[]>("providers:list"),
        ...(selection?.providerId === p.id ? { selection: null } : {}),
      });
      if (editingId === p.id) {
        setPreset(null);
        setEditingId(null);
      }
      notifications.show({ title: "Provider deleted", message: p.displayName, color: "teal" });
    } catch (e) {
      notifications.show({ title: "Could not delete", message: errText(e), color: "red" });
    } finally {
      setConfirming(null);
    }
  };

  const test = async (p: Provider) => {
    setTesting(p.id);
    try {
      const r = await call<{ ok: boolean; latencyMs: number; error?: string; model?: string }>(
        "providers:test",
        { id: p.id },
      );
      notifications.show(
        r.ok
          ? {
              title: `${p.displayName} is reachable`,
              message: `${r.model ?? p.model} · ${r.latencyMs} ms`,
              color: "teal",
            }
          : { title: `${p.displayName} failed`, message: r.error ?? "Unknown error", color: "red" },
      );
    } catch (e) {
      notifications.show({ title: `${p.displayName} failed`, message: errText(e), color: "red" });
    } finally {
      setTesting(null);
    }
  };

  return (
    <Stack gap="md">
      <Stack gap={6}>
        {providers.map((p) => (
          <Card key={p.id} withBorder padding="sm" radius="md">
            <Group justify="space-between" wrap="nowrap">
              <Group gap="sm" wrap="nowrap">
                <IconCpu size={18} color="var(--app-text-3)" />
                <div>
                  <Group gap={6}>
                    <Text size="sm" fw={600}>
                      {p.displayName}
                    </Text>
                    {p.isDefault && (
                      <Badge size="xs" color="indigo">
                        default
                      </Badge>
                    )}
                  </Group>
                  <Text size="xs" c="var(--app-text-3)">
                    {p.model} · {p.type.replaceAll("_", " ")} ·{" "}
                    {p.type === "mock" ? "offline" : p.apiKeyRef ? "key stored" : "no key"}
                  </Text>
                </div>
              </Group>
              {confirming === p.id ? (
                <Group gap={6} wrap="nowrap">
                  <Button size="xs" variant="default" onClick={() => setConfirming(null)}>
                    Keep
                  </Button>
                  <Button size="xs" color="red" onClick={() => remove(p)}>
                    Delete provider
                  </Button>
                </Group>
              ) : (
                <Group gap={6} wrap="nowrap">
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    onClick={() => edit(p)}
                    aria-label={`Edit ${p.displayName}`}
                  >
                    Edit
                  </Button>
                  <Button
                    size="xs"
                    variant="default"
                    leftSection={<IconPlugConnected size={14} />}
                    loading={testing === p.id}
                    onClick={() => test(p)}
                  >
                    Test
                  </Button>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    px={6}
                    onClick={() => setConfirming(p.id)}
                    aria-label={`Delete ${p.displayName}`}
                  >
                    <IconTrash size={14} />
                  </Button>
                </Group>
              )}
            </Group>
          </Card>
        ))}
      </Stack>
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>
          Add a provider
        </div>
        <SimpleGrid cols={3} spacing="xs">
          {presets.map((p) => (
            <UnstyledButton
              key={p.label}
              onClick={() => pick(p)}
              style={{
                padding: 10,
                borderRadius: 10,
                border: `1px solid ${!editingId && preset?.label === p.label ? "var(--mantine-color-indigo-5)" : "var(--app-border)"}`,
                background:
                  !editingId && preset?.label === p.label ? "var(--app-accent-soft)" : "var(--app-surface)",
              }}
            >
              <Group gap={6} justify="space-between" wrap="nowrap">
                <Text size="sm" fw={600} truncate>
                  {p.label}
                </Text>
                {!editingId && preset?.label === p.label && (
                  <IconCheck size={14} color="var(--mantine-color-indigo-6)" />
                )}
              </Group>
              <Text size="xs" c="var(--app-text-3)" lineClamp={2}>
                {p.note}
              </Text>
            </UnstyledButton>
          ))}
        </SimpleGrid>
      </div>
      {preset && (
        <Card withBorder radius="md" padding="md">
          <Stack gap="sm">
            <TextInput label="Display name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
            {preset.type !== "mock" && (
              <>
                <TextInput
                  label="Base URL"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.currentTarget.value)}
                  placeholder="Default endpoint"
                />
                <PasswordInput
                  label="API key"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.currentTarget.value)}
                  placeholder={editingKeyRef ? "Stored — leave empty to keep it" : undefined}
                  description="Encrypted by the OS keychain. Never written to the database, logs or reports."
                />
              </>
            )}
            <ModelPicker
              value={model}
              onChange={setModel}
              type={preset.type}
              baseUrl={baseUrl}
              apiKey={apiKey}
              providerId={editingId}
            />
            <Group justify="flex-end" gap="xs">
              <Button
                variant="default"
                onClick={() => {
                  setPreset(null);
                  setEditingId(null);
                }}
              >
                Cancel
              </Button>
              <Button onClick={save} loading={saving} disabled={!name || !model.trim()}>
                Save provider
              </Button>
            </Group>
          </Stack>
        </Card>
      )}
    </Stack>
  );
}

function Appearance() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  return (
    <Stack gap="xs">
      <Text size="sm" fw={500}>
        Theme
      </Text>
      <SegmentedControl
        value={colorScheme}
        onChange={(v) => setColorScheme(v as "light" | "dark" | "auto")}
        data={[
          {
            value: "auto",
            label: (
              <Group gap={6} justify="center">
                <IconDeviceDesktop size={14} />
                System
              </Group>
            ),
          },
          {
            value: "light",
            label: (
              <Group gap={6} justify="center">
                <IconSun size={14} />
                Light
              </Group>
            ),
          },
          {
            value: "dark",
            label: (
              <Group gap={6} justify="center">
                <IconMoon size={14} />
                Dark
              </Group>
            ),
          },
        ]}
      />
    </Stack>
  );
}

interface DataSource {
  id: string;
  name: string;
  kind: string;
  location: string;
  maxRows: number;
  queries: { name: string; description: string; sql: string; params: { name: string; type: string }[] }[];
}

const OPT_IN = [
  {
    name: "api_request",
    label: "HTTP API requests",
    note: "Calls APIs on the environment's allowed hosts. Only GET is read-only; other methods follow the safety policy.",
  },
  {
    name: "db_query",
    label: "Database queries",
    note: "Runs only the named, read-only queries you define below, on a read-only connection. The agent can't write SQL.",
  },
] as const;

/** Per-project opt-in tools and read-only data sources. */
function ProjectTools() {
  const projectId = useStore((s) => s.projectId);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [sources, setSources] = useState<DataSource[]>([]);
  const [draft, setDraft] = useState<{
    name: string;
    location: string;
    query: string;
    sql: string;
    params: string;
  }>({
    name: "",
    location: "",
    query: "",
    sql: "",
    params: "",
  });

  const load = async (id: string) => {
    setEnabled((await call<{ enabled: string[] }>("tools:get", { projectId: id })).enabled);
    setSources(await call<DataSource[]>("dataSources:list", { projectId: id }));
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload only when the selected project changes.
  useEffect(() => {
    if (projectId) void load(projectId);
  }, [projectId]);

  if (!projectId)
    return (
      <Text size="sm" c="var(--app-text-3)">
        Create a project first.
      </Text>
    );

  const toggle = async (name: string, on: boolean) => {
    // Turning on database queries also lets the agent list them.
    const names = name === "db_query" ? ["db_query", "db_list_queries"] : [name];
    const next = on ? [...new Set([...enabled, ...names])] : enabled.filter((n) => !names.includes(n));
    const r = await call<{ enabled: string[] }>("tools:set", {
      projectId,
      enabled: next as never,
      disabled: [],
    });
    setEnabled(r.enabled);
  };

  const save = async () => {
    try {
      const params = draft.params
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const [name, type = "string"] = p.split(":").map((x) => x.trim());
          return { name: name!, type: type as "string" | "number" };
        });
      await call("dataSources:save", {
        projectId,
        name: draft.name,
        kind: "sqlite",
        location: draft.location,
        maxRows: 200,
        queries: [{ name: draft.query, description: "", sql: draft.sql, params }],
      });
      notifications.show({ title: "Data source saved", message: draft.name, color: "teal" });
      setDraft({ name: "", location: "", query: "", sql: "", params: "" });
      await load(projectId);
    } catch (e) {
      notifications.show({ title: "Could not save", message: errText(e), color: "red" });
    }
  };

  return (
    <Stack gap="md">
      <Text size="xs" c="var(--app-text-3)">
        These tools are off by default for every project. They apply to the selected project only.
      </Text>
      {OPT_IN.map((t) => (
        <Card key={t.name} withBorder padding="sm" radius="md">
          <Group justify="space-between" wrap="nowrap" align="flex-start">
            <div>
              <Text size="sm" fw={600}>
                {t.label}
              </Text>
              <Text size="xs" c="var(--app-text-3)">
                {t.note}
              </Text>
            </div>
            <Switch
              aria-label={t.label}
              checked={enabled.includes(t.name)}
              onChange={(e) => toggle(t.name, e.currentTarget.checked)}
            />
          </Group>
        </Card>
      ))}
      <div>
        <div className="eyebrow" style={{ marginBottom: 8 }}>
          Read-only data sources (SQLite)
        </div>
        <Stack gap={6}>
          {sources.map((s) => (
            <Card key={s.id} withBorder padding="xs" radius="md">
              <Group justify="space-between" wrap="nowrap">
                <div style={{ minWidth: 0 }}>
                  <Text size="sm" fw={600}>
                    {s.name}
                  </Text>
                  <Text size="xs" c="var(--app-text-3)" truncate>
                    {s.queries.map((q) => q.name).join(", ")} · {s.location}
                  </Text>
                </div>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="red"
                  onClick={async () => {
                    await call("dataSources:remove", { id: s.id });
                    await load(projectId);
                  }}
                >
                  Remove
                </Button>
              </Group>
            </Card>
          ))}
        </Stack>
        <Card withBorder radius="md" padding="sm" mt="xs">
          <Stack gap="xs">
            <Group grow>
              <TextInput
                label="Source name"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
              />
              <TextInput
                label="SQLite file"
                placeholder="/path/to/app.db"
                value={draft.location}
                onChange={(e) => setDraft({ ...draft, location: e.currentTarget.value })}
              />
            </Group>
            <Group grow>
              <TextInput
                label="Query name"
                placeholder="orders_by_status"
                value={draft.query}
                onChange={(e) => setDraft({ ...draft, query: e.currentTarget.value })}
              />
              <TextInput
                label="Parameters"
                placeholder="status:string, limit:number"
                value={draft.params}
                onChange={(e) => setDraft({ ...draft, params: e.currentTarget.value })}
              />
            </Group>
            <Textarea
              label="SELECT statement"
              description="One SELECT. Use :name for parameters. Runs on a read-only connection."
              autosize
              minRows={2}
              styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)", fontSize: 12 } }}
              value={draft.sql}
              onChange={(e) => setDraft({ ...draft, sql: e.currentTarget.value })}
            />
            <Group justify="flex-end">
              <Button
                size="xs"
                onClick={save}
                disabled={!draft.name || !draft.location || !draft.query || !draft.sql}
              >
                Save data source
              </Button>
            </Group>
          </Stack>
        </Card>
      </div>
    </Stack>
  );
}

/** Model providers and appearance. API keys go to the encrypted credential store and are never shown again. */
export function Settings({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  return (
    <Modal opened={opened} onClose={onClose} title={<Text fw={650}>Settings</Text>} size={680}>
      <Tabs
        defaultValue="providers"
        orientation="vertical"
        variant="pills"
        // indigo.7 keeps white labels at 4.5:1 in both themes (the dark theme's primary shade is lighter).
        color="indigo.7"
        styles={{ panel: { paddingLeft: 20 } }}
      >
        <Tabs.List w={150}>
          <Tabs.Tab value="providers" leftSection={<IconCpu size={15} />}>
            Models
          </Tabs.Tab>
          <Tabs.Tab value="tools" leftSection={<IconTool size={15} />}>
            Project tools
          </Tabs.Tab>
          <Tabs.Tab value="appearance" leftSection={<IconPalette size={15} />}>
            Appearance
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="providers">
          <ErrorBoundary label="Models">
            <Providers />
          </ErrorBoundary>
        </Tabs.Panel>
        <Tabs.Panel value="tools">
          <ProjectTools />
        </Tabs.Panel>
        <Tabs.Panel value="appearance">
          <Appearance />
        </Tabs.Panel>
      </Tabs>
    </Modal>
  );
}
