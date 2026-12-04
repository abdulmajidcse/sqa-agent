import { ActionIcon, CloseButton, Combobox, Group, Text, Tooltip, useCombobox } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconBook, IconFileText, IconPaperclip } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { call } from "../api";

/** A file read by the main process; the renderer keeps only its token, name and (for images) a preview. */
export interface PickedFile {
  token: string;
  name: string;
  kind: "image" | "text";
  size: number;
  preview?: string;
}

/** A project knowledge document mentioned with `@`. */
export interface MentionedDoc {
  id: string;
  title: string;
  version: number;
}

interface KnowledgeDoc extends MentionedDoc {
  approvalStatus: string;
  supersededBy: string | null;
}

const errText = (e: unknown) =>
  (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

export const notifyAttachError = (e: unknown) =>
  notifications.show({ title: "Could not attach the file", message: errText(e), color: "red" });

/** Reads pasted or dropped files and hands them to the main process, which returns tokens. */
export async function addFiles(files: File[]): Promise<PickedFile[]> {
  const payload = await Promise.all(
    files.map(async (f) => {
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { name: f.name || `pasted-${Date.now()}.png`, data: btoa(bin) };
    }),
  );
  return call<PickedFile[]>("attachments:add", { files: payload });
}

/** Paperclip button: opens the system file dialog for images and documents. */
export function AttachButton({
  disabled,
  onPicked,
}: {
  disabled?: boolean;
  onPicked: (f: PickedFile[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Tooltip label="Attach images or files">
      <ActionIcon
        size={26}
        variant="subtle"
        color="gray"
        aria-label="Attach files"
        loading={busy}
        disabled={disabled}
        onClick={async () => {
          setBusy(true);
          try {
            onPicked(await call<PickedFile[]>("attachments:pick"));
          } catch (e) {
            notifyAttachError(e);
          } finally {
            setBusy(false);
          }
        }}
      >
        <IconPaperclip size={16} />
      </ActionIcon>
    </Tooltip>
  );
}

/** Chips for attached files and mentioned documents, each removable. */
export function AttachmentChips({
  files,
  docs,
  onRemoveFile,
  onRemoveDoc,
}: {
  files: PickedFile[];
  docs: MentionedDoc[];
  onRemoveFile: (f: PickedFile) => void;
  onRemoveDoc: (d: MentionedDoc) => void;
}) {
  if (!files.length && !docs.length) return null;
  const chip = (key: string, icon: React.ReactNode, label: string, onRemove: () => void, testId: string) => (
    <Group
      key={key}
      gap={6}
      wrap="nowrap"
      data-testid={testId}
      style={{
        border: "1px solid var(--app-border)",
        borderRadius: 8,
        padding: "3px 4px 3px 6px",
        background: "var(--app-bg)",
        maxWidth: 220,
      }}
    >
      {icon}
      <Text size="xs" truncate>
        {label}
      </Text>
      <CloseButton size="xs" aria-label={`Remove ${label}`} onClick={onRemove} />
    </Group>
  );
  return (
    <Group gap={6} px={4} pb={4}>
      {files.map((f) =>
        chip(
          f.token,
          f.preview ? (
            <img
              src={f.preview}
              alt=""
              style={{ width: 22, height: 22, objectFit: "cover", borderRadius: 4 }}
            />
          ) : (
            <IconFileText size={15} color="var(--app-text-3)" />
          ),
          f.name,
          () => onRemoveFile(f),
          "attachment-chip",
        ),
      )}
      {docs.map((d) =>
        chip(
          d.id,
          <IconBook size={15} color="var(--mantine-color-indigo-6)" />,
          `@${d.title}`,
          () => onRemoveDoc(d),
          "mention-chip",
        ),
      )}
    </Group>
  );
}

/**
 * `@` mentions, like Claude Code's file mentions: typing `@` in the goal lists the project's current knowledge
 * documents; picking one attaches its full text to the goal. Returns the dropdown and a key handler for the textarea.
 */
export function useMentions({
  projectId,
  goal,
  setGoal,
  caret,
  onMention,
}: {
  projectId: string | null;
  goal: string;
  setGoal: (g: string) => void;
  caret: () => number;
  onMention: (d: MentionedDoc) => void;
}) {
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const combobox = useCombobox();
  // The `@word` right before the caret, if any.
  const [query, setQuery] = useState<{ start: number; text: string } | null>(null);

  useEffect(() => {
    if (!query || !projectId) return;
    call<KnowledgeDoc[]>("knowledge:list", { projectId })
      .then((d) => setDocs(d.filter((x) => !x.supersededBy)))
      .catch(() => setDocs([]));
  }, [query, projectId]);

  const update = (value: string, at: number) => {
    const m = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, at));
    if (m) {
      setQuery({ start: at - m[2]!.length - 1, text: m[2]!.toLowerCase() });
      combobox.openDropdown();
    } else {
      setQuery(null);
      combobox.closeDropdown();
    }
  };

  const matches = query ? docs.filter((d) => d.title.toLowerCase().includes(query.text)).slice(0, 8) : [];

  const choose = (id: string) => {
    const d = docs.find((x) => x.id === id);
    if (!d || !query) return;
    // Replace the typed `@word` with `@Title `.
    const end = caret();
    setGoal(`${goal.slice(0, query.start)}@${d.title} ${goal.slice(end)}`);
    onMention(d);
    setQuery(null);
    combobox.closeDropdown();
  };

  const dropdown = (
    <Combobox.Dropdown hidden={!query}>
      <Combobox.Options>
        {!matches.length ? (
          <Combobox.Empty>
            {docs.length
              ? "No matching documents"
              : "No project documents yet. Add them in Project knowledge."}
          </Combobox.Empty>
        ) : (
          matches.map((d) => (
            <Combobox.Option key={d.id} value={d.id}>
              <Group gap={8} wrap="nowrap">
                <IconBook size={14} color="var(--app-text-3)" />
                <Text size="sm" truncate>
                  {d.title}
                </Text>
                <Text size="xs" c="var(--app-text-3)">
                  v{d.version}
                  {d.approvalStatus === "approved" ? "" : " · draft"}
                </Text>
              </Group>
            </Combobox.Option>
          ))
        )}
      </Combobox.Options>
    </Combobox.Dropdown>
  );

  /** Arrow keys, Enter and Escape drive the list while it is open; returns true when the key was handled. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!combobox.dropdownOpened || !query) return false;
    if (e.key === "ArrowDown") combobox.selectNextOption();
    else if (e.key === "ArrowUp") combobox.selectPreviousOption();
    else if ((e.key === "Enter" || e.key === "Tab") && matches.length) {
      const i = combobox.getSelectedOptionIndex();
      choose((matches[i] ?? matches[0])!.id);
    } else if (e.key === "Escape") {
      setQuery(null);
      combobox.closeDropdown();
    } else return false;
    e.preventDefault();
    return true;
  };

  return { combobox, dropdown, update, choose, onKeyDown };
}
