import { Alert, Badge, Button, Code, Group, Kbd, Modal, Stack, Text, ThemeIcon } from "@mantine/core";
import { IconAlertTriangle, IconHandStop, IconShieldLock } from "@tabler/icons-react";
import { useEffect } from "react";
import { call } from "../api";
import { useStore } from "../store";
import { EnvBadge, Kv, toolMeta } from "./ui";

const RISK_COPY: Record<string, string> = {
  mutate: "Changes data in the target",
  destructive: "May delete or irreversibly change data",
  upload: "Sends a file to the target",
  download: "Downloads a file from the target",
  external: "Talks to a host outside the allowed domains",
  auth: "Signs in or changes authentication",
};

/** Shown whenever the policy engine asks for a decision. The native browser view is hidden while it is open. */
export function ApprovalDialog() {
  const run = useStore((s) => s.run);
  const req = run && !run.finished ? run.approval : null;
  const decide = (decision: "allow_once" | "reject" | "take_control") => {
    if (req) void call("runs:approve", { approvalId: req.id, decision });
  };

  useEffect(() => {
    if (!req) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) decide("allow_once");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const prod = req?.environment === "production" || req?.environment === "unknown";
  return (
    <Modal
      opened={!!req}
      onClose={() => decide("reject")}
      withCloseButton={false}
      size={520}
      closeOnClickOutside={false}
      padding="lg"
    >
      {req && (
        <Stack gap="md" data-testid="approval-dialog">
          <Group gap="sm" wrap="nowrap" align="flex-start">
            <ThemeIcon size={40} radius="md" color={prod ? "red" : "yellow"} variant="light">
              <IconShieldLock size={22} />
            </ThemeIcon>
            <div style={{ flex: 1 }}>
              <Text fw={650} size="lg" lh={1.3}>
                Approve this action?
              </Text>
              <Text size="sm" c="var(--app-text-3)">
                The agent paused before doing something that needs your decision.
              </Text>
            </div>
          </Group>
          <div
            style={{
              padding: 14,
              borderRadius: 10,
              background: "var(--app-surface-2)",
              border: "1px solid var(--app-border)",
            }}
          >
            <Text fw={600} size="md" mb={8} className="selectable">
              {toolMeta(req.tool).verb}
              {req.requestedAction.match(/"[^"]*"/)?.[0]
                ? ` ${req.requestedAction
                    .match(/"[^"]*"/)?.[0]
                    .replace(/^"|"$/g, "“")
                    .replace(/“$/, "”")}`
                : ""}
            </Text>
            <Stack gap={6}>
              <Kv k="Environment">
                <Group gap={6} component="span">
                  <EnvBadge kind={req.environment} size="xs" />
                </Group>
              </Kv>
              <Kv k="Target">
                <Code>{req.targetDomain}</Code> {req.targetRecord}
              </Kv>
              <Kv k="Effect">{req.expectedEffect}</Kv>
              <Kv k="Risk">
                <Badge size="xs" color={req.risk === "destructive" ? "red" : "yellow"} mr={6}>
                  {req.risk}
                </Badge>
                {RISK_COPY[req.risk] ?? ""}
              </Kv>
              <Kv k="Policy">{req.reason}</Kv>
            </Stack>
          </div>
          {prod && (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />} p="xs">
              <Text size="xs">
                This is a production environment. Approving allows exactly this one action.
              </Text>
            </Alert>
          )}
          <Group justify="space-between" gap="xs">
            <Button
              variant="subtle"
              color="gray"
              leftSection={<IconHandStop size={15} />}
              onClick={() => decide("take_control")}
            >
              I'll do it myself
            </Button>
            <Group gap="xs">
              <Button variant="default" onClick={() => decide("reject")}>
                Reject
              </Button>
              <Button
                color={prod ? "red" : "indigo"}
                onClick={() => decide("allow_once")}
                rightSection={<Kbd size="xs">⌘↵</Kbd>}
              >
                Allow once
              </Button>
            </Group>
          </Group>
          <Text size="xs" c="var(--app-text-3)">
            Rejecting records the affected case as skipped by policy. The agent will not retry it.
          </Text>
        </Stack>
      )}
    </Modal>
  );
}
