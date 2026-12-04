import {
  Badge,
  Button,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Tabs,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBook, IconBrain, IconCheck, IconPencil, IconTrash, IconUpload } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { call } from "../api";
import { useStore } from "../store";
import { EmptyState, relativeTime } from "./ui";

interface KnowledgeDoc {
  id: string;
  title: string;
  source: string;
  mimeType: string;
  version: number;
  approvalStatus: string;
  supersededBy: string | null;
  createdAt: string;
}

const errText = (e: unknown) =>
  (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

/**
 * Project documents (requirements, specs, runbooks). New uploads are drafts; the agent only cites approved, current
 * versions. Uploading a document with the same title adds a new version.
 */
export function Knowledge({ opened, onClose }: { opened: boolean; onClose: () => void }) {
  const projectId = useStore((s) => s.projectId);
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);

  const load = async (id: string) => setDocs(await call<KnowledgeDoc[]>("knowledge:list", { projectId: id }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the dialog opens or the project changes.
  useEffect(() => {
    if (opened && projectId) void load(projectId);
  }, [opened, projectId]);

  const add = async () => {
    if (!projectId) return;
    setBusy(true);
    try {
      const r = await call<{ cancelled: boolean; version?: number; sections?: number }>("knowledge:ingest", {
        projectId,
        ...(title ? { title } : {}),
      });
      if (!r.cancelled) {
        notifications.show({
          title: "Document added as a draft",
          message: `Version ${r.version}, ${r.sections} section(s). Approve it so the agent can use it.`,
          color: "teal",
        });
        setTitle("");
        await load(projectId);
      }
    } catch (e) {
      notifications.show({ title: "Could not add the document", message: errText(e), color: "red" });
    } finally {
      setBusy(false);
    }
  };

  const approve = async (doc: KnowledgeDoc) => {
    if (!projectId) return;
    await call("knowledge:approve", { projectId, documentId: doc.id });
    await load(projectId);
  };

  const remove = async (doc: KnowledgeDoc) => {
    if (!projectId) return;
    try {
      await call("knowledge:remove", { projectId, documentId: doc.id });
      notifications.show({
        title: "Document deleted",
        message: `${doc.title} v${doc.version}`,
        color: "teal",
      });
    } catch (e) {
      notifications.show({ title: "Could not delete the document", message: errText(e), color: "red" });
    } finally {
      setConfirming(null);
      await load(projectId);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title={<Text fw={650}>Project knowledge</Text>} size={620}>
      <Tabs defaultValue="documents" keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="documents" leftSection={<IconBook size={14} />}>
            Documents
          </Tabs.Tab>
          <Tabs.Tab value="memory" leftSection={<IconBrain size={14} />}>
            Memory
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="documents">{documents()}</Tabs.Panel>
        <Tabs.Panel value="memory">{projectId && <Memory projectId={projectId} />}</Tabs.Panel>
      </Tabs>
    </Modal>
  );

  function documents() {
    return (
      <Stack gap="md">
        <Text size="xs" c="var(--app-text-3)">
          Requirements and specs the agent may cite. Text is redacted on import. Only approved, current
          versions are used.
        </Text>
        <Group align="flex-end" gap="xs">
          <TextInput
            style={{ flex: 1 }}
            label="Title (optional)"
            placeholder="Defaults to the file name; the same title adds a new version"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
          <Button leftSection={<IconUpload size={14} />} onClick={add} loading={busy} disabled={!projectId}>
            Add document…
          </Button>
        </Group>
        <ScrollArea.Autosize mah={360} type="hover">
          {docs.length === 0 ? (
            <EmptyState icon={IconBook} title="No documents yet">
              Markdown, text, HTML, PDF and Word files are supported.
            </EmptyState>
          ) : (
            <Stack gap={6} data-testid="knowledge-docs">
              {docs.map((d) => (
                <Group
                  key={d.id}
                  justify="space-between"
                  wrap="nowrap"
                  p="xs"
                  style={{ border: "1px solid var(--app-border)", borderRadius: 8 }}
                  data-status={d.supersededBy ? "superseded" : d.approvalStatus}
                >
                  <div style={{ minWidth: 0 }}>
                    <Group gap={6} wrap="nowrap">
                      <Text size="sm" fw={600} truncate>
                        {d.title}
                      </Text>
                      <Badge size="xs" color="gray" variant="outline">
                        v{d.version}
                      </Badge>
                      {d.supersededBy ? (
                        <Badge size="xs" color="gray">
                          superseded
                        </Badge>
                      ) : d.approvalStatus === "approved" ? (
                        <Badge size="xs" color="teal">
                          approved
                        </Badge>
                      ) : (
                        <Badge size="xs" color="yellow">
                          draft
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c="var(--app-text-3)">
                      {d.mimeType} · added {relativeTime(d.createdAt)}
                    </Text>
                  </div>
                  {confirming === d.id ? (
                    <Group gap={4} wrap="nowrap">
                      <Button size="compact-xs" variant="default" onClick={() => setConfirming(null)}>
                        Keep
                      </Button>
                      <Button size="compact-xs" color="red" onClick={() => remove(d)}>
                        Delete v{d.version}
                      </Button>
                    </Group>
                  ) : (
                    <Group gap={4} wrap="nowrap">
                      {d.approvalStatus !== "approved" && !d.supersededBy && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          leftSection={<IconCheck size={12} />}
                          onClick={() => approve(d)}
                        >
                          Approve
                        </Button>
                      )}
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        aria-label={`Delete ${d.title} v${d.version}`}
                        onClick={() => setConfirming(d.id)}
                      >
                        <IconTrash size={13} />
                      </Button>
                    </Group>
                  )}
                </Group>
              ))}
            </Stack>
          )}
        </ScrollArea.Autosize>
      </Stack>
    );
  }
}

interface MemoryRow {
  id: string;
  type: string;
  key: string;
  value: string;
  confirmed: boolean;
  originRunId: string | null;
  createdAt: string;
  updatedAt: string | null;
}

/**
 * Facts the agent proposed during runs. Proposals stay unconfirmed until the user confirms them; only confirmed
 * memories reach the model in later runs. Users can correct the text or delete a memory.
 */
function Memory({ projectId }: { projectId: string }) {
  const [rows, setRows] = useState<MemoryRow[]>([]);
  const [editing, setEditing] = useState<{ id: string; key: string; value: string } | null>(null);
  const load = async () => setRows(await call<MemoryRow[]>("memory:list", { projectId }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the project changes.
  useEffect(() => {
    void load();
  }, [projectId]);

  const update = async (memoryId: string, patch: { key?: string; value?: string; confirmed?: boolean }) => {
    try {
      await call("memory:update", { projectId, memoryId, ...patch });
      await load();
      return true;
    } catch (e) {
      notifications.show({ title: "Could not update the memory", message: errText(e), color: "red" });
      return false;
    }
  };
  const remove = async (memoryId: string) => {
    await call("memory:remove", { projectId, memoryId });
    await load();
  };
  const pending = rows.filter((r) => !r.confirmed).length;

  return (
    <Stack gap="md">
      <Text size="xs" c="var(--app-text-3)">
        Things the agent learned about this application. Only confirmed memories are given to the agent in
        later runs.{pending ? ` ${pending} waiting for review.` : ""}
      </Text>
      <ScrollArea.Autosize mah={400} type="hover">
        {rows.length === 0 ? (
          <EmptyState icon={IconBrain} title="No memories yet">
            The agent proposes memories during runs, for example how to reach a page or which test data to
            use.
          </EmptyState>
        ) : (
          <Stack gap={6} data-testid="memories">
            {rows.map((m) =>
              editing?.id === m.id ? (
                <Stack
                  key={m.id}
                  gap={6}
                  p="xs"
                  style={{ border: "1px solid var(--app-border-strong)", borderRadius: 8 }}
                >
                  <TextInput
                    size="xs"
                    label="Topic"
                    value={editing.key}
                    onChange={(e) => setEditing({ ...editing, key: e.currentTarget.value })}
                  />
                  <Textarea
                    size="xs"
                    label="Memory text"
                    autosize
                    minRows={2}
                    value={editing.value}
                    onChange={(e) => setEditing({ ...editing, value: e.currentTarget.value })}
                  />
                  <Group justify="flex-end" gap="xs">
                    <Button size="compact-xs" variant="default" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                    <Button
                      size="compact-xs"
                      disabled={editing.key.trim().length < 3 || editing.value.trim().length < 3}
                      onClick={async () => {
                        if (await update(m.id, { key: editing.key, value: editing.value })) setEditing(null);
                      }}
                    >
                      Save
                    </Button>
                  </Group>
                </Stack>
              ) : (
                <Group
                  key={m.id}
                  justify="space-between"
                  wrap="nowrap"
                  align="flex-start"
                  p="xs"
                  style={{ border: "1px solid var(--app-border)", borderRadius: 8 }}
                  data-status={m.confirmed ? "confirmed" : "proposed"}
                >
                  <div style={{ minWidth: 0 }}>
                    <Group gap={6} wrap="nowrap">
                      <Text size="sm" fw={600} truncate>
                        {m.key}
                      </Text>
                      <Badge size="xs" color="gray" variant="outline">
                        {m.type.replaceAll("_", " ")}
                      </Badge>
                      {m.confirmed ? (
                        <Badge size="xs" color="teal">
                          confirmed
                        </Badge>
                      ) : (
                        <Badge size="xs" color="yellow">
                          proposed
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" mt={2} style={{ whiteSpace: "pre-wrap" }}>
                      {m.value}
                    </Text>
                    <Text size="xs" c="var(--app-text-3)" mt={2}>
                      {m.originRunId ? "Proposed by the agent" : "Added"} {relativeTime(m.createdAt)}
                      {m.updatedAt ? ` · edited ${relativeTime(m.updatedAt)}` : ""}
                    </Text>
                  </div>
                  <Group gap={4} wrap="nowrap">
                    {!m.confirmed && (
                      <Button
                        size="compact-xs"
                        variant="light"
                        leftSection={<IconCheck size={12} />}
                        onClick={() => update(m.id, { confirmed: true })}
                      >
                        Confirm
                      </Button>
                    )}
                    {m.confirmed && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() => update(m.id, { confirmed: false })}
                      >
                        Unconfirm
                      </Button>
                    )}
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      aria-label={`Edit ${m.key}`}
                      onClick={() => setEditing({ id: m.id, key: m.key, value: m.value })}
                    >
                      <IconPencil size={13} />
                    </Button>
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="red"
                      aria-label={`Delete ${m.key}`}
                      onClick={() => remove(m.id)}
                    >
                      <IconTrash size={13} />
                    </Button>
                  </Group>
                </Group>
              ),
            )}
          </Stack>
        )}
      </ScrollArea.Autosize>
    </Stack>
  );
}
