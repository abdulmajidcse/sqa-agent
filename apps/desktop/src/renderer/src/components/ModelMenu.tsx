import { Button, Combobox, Group, ScrollArea, Text, useCombobox } from "@mantine/core";
import { IconCheck, IconChevronDown, IconCpu, IconSettings } from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import { call } from "../api";
import { useStore } from "../store";

interface ModelListing {
  models: { id: string; label: string }[];
  source: "provider" | "suggested";
}

/**
 * Model menu in the composer, like the model switch of chat assistants: lists each saved provider's models (the
 * provider's own list when it answers, the built-in suggestions otherwise) and accepts a typed model name. The pick
 * applies only to the chat on screen (or the next new chat): other chats, and new chats after this one, keep or start
 * from the default provider's saved model. Settings is not changed.
 */
export function ModelMenu({ disabled, onManage }: { disabled?: boolean; onManage: () => void }) {
  const { providers, set, pickModel } = useStore();
  const draft = useStore((s) => s.selection);
  const chatPick = useStore((s) => s.run?.selection ?? null);
  const onChat = useStore((s) => !!s.run);
  // A chat shows the model it runs with; a new chat shows the pick for it (the default provider's model).
  const valid = (x: typeof draft) => !!x && providers.some((p) => p.id === x.providerId);
  const selection = onChat && valid(chatPick) ? chatPick : draft;
  const [lists, setLists] = useState<Record<string, ModelListing>>({});
  const [search, setSearch] = useState("");
  const combobox = useCombobox({
    onDropdownClose: () => setSearch(""),
    onDropdownOpen: () => combobox.focusSearchInput(),
  });

  // Keep the selection pointing at a saved provider (the default one first).
  useEffect(() => {
    if (draft && providers.some((p) => p.id === draft.providerId)) return;
    const p = providers.find((x) => x.isDefault) ?? providers[0];
    set({ selection: p ? { providerId: p.id, model: p.model } : null });
  }, [providers, draft, set]);

  // Model lists are fetched once per provider, when the menu first opens.
  const opened = combobox.dropdownOpened;
  useEffect(() => {
    if (!opened) return;
    for (const p of providers) {
      if (lists[p.id]) continue;
      call<ModelListing>("providers:models", { id: p.id })
        .catch(() => ({ models: [], source: "suggested" as const }))
        .then((l) => setLists((cur) => ({ ...cur, [p.id]: l })));
    }
  }, [opened, providers, lists]);

  const current = providers.find((p) => p.id === selection?.providerId);
  const q = search.trim().toLowerCase();
  const groups = useMemo(
    () =>
      providers.map((p) => {
        // One entry per id (gateways may repeat one), and the saved model is always offered even if unlisted.
        const unique = [...new Map((lists[p.id]?.models ?? []).map((m) => [m.id, m])).values()];
        const all = unique.some((m) => m.id === p.model)
          ? unique
          : [{ id: p.model, label: p.model }, ...unique];
        return {
          provider: p,
          models: all.filter(
            (m) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
          ),
        };
      }),
    [providers, lists, q],
  );
  const exact = groups.some((g) => g.models.some((m) => m.id === search.trim()));

  const choose = (value: string) => {
    const [providerId, ...rest] = value.split("\u0000");
    const model = rest.join("\u0000");
    // Only the chat on screen (or the next new chat) changes; other chats keep their own model.
    if (providerId && model) pickModel({ providerId, model });
    combobox.closeDropdown();
  };

  if (!providers.length)
    return (
      <Button
        size="compact-xs"
        variant="subtle"
        color="gray"
        leftSection={<IconSettings size={13} />}
        onClick={onManage}
        data-testid="model-menu"
      >
        Add a model provider
      </Button>
    );

  return (
    <Combobox store={combobox} onOptionSubmit={choose} width={320} position="top-start" withinPortal>
      <Combobox.Target>
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          disabled={disabled}
          leftSection={<IconCpu size={13} />}
          rightSection={<IconChevronDown size={12} />}
          onClick={() => combobox.toggleDropdown()}
          aria-label={`Model: ${selection?.model ?? "Choose a model"}${current && providers.length > 1 ? ` · ${current.displayName}` : ""}`}
          data-testid="model-menu"
          styles={{ label: { maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" } }}
        >
          {selection?.model ?? "Choose a model"}
          {current && providers.length > 1 ? ` · ${current.displayName}` : ""}
        </Button>
      </Combobox.Target>
      <Combobox.Dropdown>
        <Combobox.Search
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          placeholder="Search or type a model name"
          aria-label="Search models"
        />
        <Combobox.Options>
          <ScrollArea.Autosize mah={320} type="scroll">
            {groups.map(({ provider, models }) => (
              <Combobox.Group key={provider.id} label={provider.displayName}>
                {!lists[provider.id] && (
                  <Text size="xs" c="dimmed" px="xs" py={4}>
                    Loading models…
                  </Text>
                )}
                {models.map((m) => {
                  const active = selection?.providerId === provider.id && selection.model === m.id;
                  return (
                    <Combobox.Option key={m.id} value={`${provider.id}\u0000${m.id}`} active={active}>
                      <Group gap={6} wrap="nowrap" justify="space-between">
                        <div style={{ minWidth: 0 }}>
                          <Text size="sm" truncate>
                            {m.label}
                          </Text>
                          {m.label !== m.id && (
                            <Text size="xs" c="dimmed" truncate>
                              {m.id}
                            </Text>
                          )}
                        </div>
                        {active && <IconCheck size={14} color="var(--mantine-color-indigo-6)" />}
                      </Group>
                    </Combobox.Option>
                  );
                })}
                {/* A typed name the list doesn't have: use it with this provider. */}
                {search.trim() && !exact && (
                  <Combobox.Option value={`${provider.id}\u0000${search.trim()}`}>
                    <Text size="sm">Use “{search.trim()}”</Text>
                  </Combobox.Option>
                )}
              </Combobox.Group>
            ))}
          </ScrollArea.Autosize>
        </Combobox.Options>
        <Combobox.Footer>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<IconSettings size={13} />}
            onClick={() => {
              combobox.closeDropdown();
              onManage();
            }}
          >
            Manage providers
          </Button>
        </Combobox.Footer>
      </Combobox.Dropdown>
    </Combobox>
  );
}
