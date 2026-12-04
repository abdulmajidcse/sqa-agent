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

/** A file found by `@` search; main keeps the path behind the token. */
interface FoundFile {
  token: string;
  name: string;
  path: string;
  size: number;
}

type Option =
  | { value: string; kind: "doc"; doc: KnowledgeDoc }
  | { value: string; kind: "file"; file: FoundFile };

/**
 * `@` mentions, like Claude Code's: typing `@` lists the project's current knowledge documents and files anywhere in
 * the home folder whose path matches what follows the `@`. Picking a document attaches its full text; picking a file
 * reads it (in main) as an attachment. Returns the dropdown and a key handler for the textarea.
 */
export function useMentions({
  projectId,
  goal,
  setGoal,
  caret,
  onMention,
  onFile,
}: {
  projectId: string | null;
  goal: string;
  setGoal: (g: string) => void;
  caret: () => number;
  onMention: (d: MentionedDoc) => void;
  onFile: (f: PickedFile) => void;
}) {
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [found, setFound] = useState<FoundFile[]>([]);
  const [searching, setSearching] = useState(false);
  const combobox = useCombobox();
  // The `@word` right before the caret, if any.
  const [query, setQuery] = useState<{ start: number; text: string } | null>(null);
  const open = query !== null;

  useEffect(() => {
    if (!open || !projectId) return;
    call<KnowledgeDoc[]>("knowledge:list", { projectId })
      .then((d) => setDocs(d.filter((x) => !x.supersededBy)))
      .catch(() => setDocs([]));
  }, [open, projectId]);

  // Searching the disk is debounced; results for an older query are dropped.
  const text = query?.text;
  useEffect(() => {
    if (text === undefined) return;
    let stale = false;
    setSearching(true);
    const t = setTimeout(() => {
      call<FoundFile[]>("files:search", { query: text })
        .then((f) => !stale && setFound(f))
        .catch(() => !stale && setFound([]))
        .finally(() => !stale && setSearching(false));
    }, 150);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [text]);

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

  const options: Option[] = query
    ? [
        ...docs
          .filter((d) => d.title.toLowerCase().includes(query.text))
          .slice(0, 5)
          .map((doc) => ({ value: `doc:${doc.id}`, kind: "doc" as const, doc })),
        ...found.slice(0, 10).map((file) => ({ value: `file:${file.token}`, kind: "file" as const, file })),
      ]
    : [];

  const close = () => {
    setQuery(null);
    combobox.closeDropdown();
  };

  const choose = (value: string) => {
    const o = options.find((x) => x.value === value);
    if (!o || !query) return;
    const end = caret();
    const label = o.kind === "doc" ? o.doc.title : o.file.name;
    // Replace the typed `@word` with `@name `.
    setGoal(`${goal.slice(0, query.start)}@${label} ${goal.slice(end)}`);
    if (o.kind === "doc") onMention(o.doc);
    else call<PickedFile>("files:attach", { token: o.file.token }).then(onFile).catch(notifyAttachError);
    close();
  };

  const dropdown = (
    <Combobox.Dropdown hidden={!query}>
      <Combobox.Options mah={320} style={{ overflowY: "auto" }}>
        {!options.length ? (
          <Combobox.Empty>{searching ? "Searching files…" : "No matching documents or files"}</Combobox.Empty>
        ) : (
          options.map((o) => (
            <Combobox.Option key={o.value} value={o.value}>
              {o.kind === "doc" ? (
                <Group gap={8} wrap="nowrap">
                  <IconBook size={14} color="var(--mantine-color-indigo-6)" />
                  <Text size="sm" truncate>
                    {o.doc.title}
                  </Text>
                  <Text size="xs" c="var(--app-text-3)">
                    v{o.doc.version}
                    {o.doc.approvalStatus === "approved" ? "" : " · draft"}
                  </Text>
                </Group>
              ) : (
                <Group gap={8} wrap="nowrap">
                  <IconFileText size={14} color="var(--app-text-3)" />
                  <div style={{ minWidth: 0 }}>
                    <Text size="sm" truncate>
                      {o.file.name}
                    </Text>
                    <Text size="xs" c="var(--app-text-3)" truncate>
                      {o.file.path}
                    </Text>
                  </div>
                </Group>
              )}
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
    else if ((e.key === "Enter" || e.key === "Tab") && options.length) {
      const i = combobox.getSelectedOptionIndex();
      choose((options[i] ?? options[0])!.value);
    } else if (e.key === "Escape") close();
    else return false;
    e.preventDefault();
    return true;
  };

  return { combobox, dropdown, update, choose, onKeyDown };
}
