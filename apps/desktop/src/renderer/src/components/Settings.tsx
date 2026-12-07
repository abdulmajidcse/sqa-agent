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
  Tabs,
  Text,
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
                    {p.model} · {PROVIDER_NAMES[p.type] ?? p.type} ·{" "}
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

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  omniroute: "OmniRoute",
  mock: "Mock",
};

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

/** Model providers and appearance. API keys go to the encrypted credential store and are never shown again. */
export function Settings({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  return (
    <Modal opened={opened} onClose={onClose} title={<Text fw={650}>Settings</Text>} size={680}>
      <Tabs
        defaultValue="providers"
        orientation="vertical"
        variant="unstyled"
        classNames={{ list: "settings-nav", tab: "settings-tab", panel: "settings-panel" }}
      >
        <Tabs.List>
          <Tabs.Tab value="providers" leftSection={<IconCpu size={16} stroke={1.8} />}>
            Models
          </Tabs.Tab>
          <Tabs.Tab value="appearance" leftSection={<IconPalette size={16} stroke={1.8} />}>
            Appearance
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="providers">
          <ErrorBoundary label="Models">
            <Providers />
          </ErrorBoundary>
        </Tabs.Panel>
        <Tabs.Panel value="appearance">
          <Appearance />
        </Tabs.Panel>
      </Tabs>
    </Modal>
  );
}
