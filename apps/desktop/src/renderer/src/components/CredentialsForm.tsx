import { Button, Group, PasswordInput, Text, TextInput } from "@mantine/core";
import { IconKey } from "@tabler/icons-react";
import { useState } from "react";
import { call } from "../api";

/**
 * The agent asked for sign-in details. They go straight to the main process as run-only secrets: the model sees
 * only their refs, and nothing is saved or shown in the chat.
 */
export function CredentialsForm({ runId, prompt }: { runId: string; prompt: string }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!username || !password) return;
    setBusy(true);
    setError(null);
    try {
      await call("control:credentials", { runId, username, password });
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
      setBusy(false);
    }
  };

  return (
    <form
      className="credentials-card rise"
      data-testid="credentials-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Group gap={8} wrap="nowrap" align="flex-start" mb={8}>
        <div className="mode-icon" data-color="yellow">
          <IconKey size={15} />
        </div>
        <div style={{ minWidth: 0 }}>
          <Text size="sm" fw={600}>
            Sign-in needed
          </Text>
          <Text size="xs" c="var(--app-text-2)" lh={1.4}>
            {prompt}
          </Text>
        </div>
      </Group>
      <Group gap={6} grow wrap="nowrap" align="flex-end">
        <TextInput
          size="xs"
          label="Username or email"
          autoComplete="off"
          value={username}
          onChange={(e) => setUsername(e.currentTarget.value)}
          data-autofocus
        />
        <PasswordInput
          size="xs"
          label="Password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
        />
      </Group>
      <Group justify="space-between" mt={8} wrap="nowrap">
        <Text size="xs" c={error ? "red" : "var(--app-text-3)"}>
          {error ?? "Used for this chat only. Never saved or shown to the model."}
        </Text>
        <Group gap={6} wrap="nowrap">
          <Button
            size="compact-sm"
            variant="subtle"
            color="gray"
            onClick={() =>
              call("control:return", { runId, completed: false, note: "user did not give sign-in details" })
            }
          >
            Skip
          </Button>
          <Button size="compact-sm" type="submit" loading={busy} disabled={!username || !password}>
            Sign in
          </Button>
        </Group>
      </Group>
    </form>
  );
}
