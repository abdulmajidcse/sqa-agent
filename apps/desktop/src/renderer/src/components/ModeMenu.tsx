import { Button, Group, Kbd, Menu, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { ActionMode } from "@sqa/shared";
import {
  IconBolt,
  IconCheck,
  IconChevronDown,
  IconEye,
  IconHandStop,
  IconShieldCheck,
  type TablerIcon,
} from "@tabler/icons-react";
import { call } from "../api";
import { rememberMode, useStore } from "../store";

/** The modes the composer offers, in menu order. "auto" (environment-based) stays for saved environments only. */
export const MODES: { mode: ActionMode; label: string; help: string; icon: TablerIcon; color: string }[] = [
  {
    mode: "autonomous",
    label: "Auto",
    help: "Works on its own. Never stops to ask for approval.",
    icon: IconBolt,
    color: "indigo",
  },
  {
    mode: "full",
    label: "Accept changes",
    help: "Makes changes freely; asks before deleting or other destructive actions.",
    icon: IconShieldCheck,
    color: "teal",
  },
  {
    mode: "ask",
    label: "Ask first",
    help: "Asks you before every change, upload or destructive action.",
    icon: IconHandStop,
    color: "yellow",
  },
  {
    mode: "read_only",
    label: "Read-only",
    help: "Only looks. Changes, uploads and destructive actions are blocked.",
    icon: IconEye,
    color: "gray",
  },
];

/** The composer's mode and how to change it; a running chat switches from the agent's next action. */
export function useMode() {
  const mode = useStore((s) => s.mode);
  const choose = (next: ActionMode) => {
    const { mode: cur, run, set } = useStore.getState();
    if (next === cur) return;
    set({ mode: next });
    rememberMode(next);
    if (run && !run.finished)
      call("runs:mode", { runId: run.runId, mode: next }).catch((e: Error) =>
        notifications.show({ title: "Could not change the mode", message: e.message, color: "red" }),
      );
  };
  /** ⇧Tab in the composer cycles modes, as in Claude Code. */
  const cycle = () => {
    const i = MODES.findIndex((m) => m.mode === useStore.getState().mode);
    choose(MODES[(i + 1) % MODES.length]!.mode);
  };
  return { mode, choose, cycle };
}

/**
 * Mode menu in the composer, like Claude Code's permission modes: what the agent may do without asking. The pick
 * sticks for the next messages.
 */
export function ModeMenu() {
  const { mode, choose } = useMode();
  const current = MODES.find((m) => m.mode === mode) ?? MODES[0]!;

  return (
    <Menu position="top-start" width={300} offset={6} withinPortal>
      <Menu.Target>
        <Button
          size="compact-xs"
          variant="subtle"
          color={current.mode === "autonomous" ? "indigo" : "gray"}
          leftSection={<current.icon size={13} />}
          rightSection={<IconChevronDown size={12} />}
          aria-label={`Mode: ${current.label}`}
          data-testid="mode-menu"
        >
          {current.label}
        </Button>
      </Menu.Target>
      <Menu.Dropdown p={4}>
        <Group justify="space-between" px={10} pt={6} pb={4}>
          <Text size="xs" fw={600} c="var(--app-text-3)" tt="uppercase" style={{ letterSpacing: 0.4 }}>
            Mode
          </Text>
          <Text size="xs" c="var(--app-text-3)">
            <Kbd size="xs">⇧</Kbd> <Kbd size="xs">Tab</Kbd> to switch
          </Text>
        </Group>
        {MODES.map((m) => (
          <Menu.Item
            key={m.mode}
            onClick={() => choose(m.mode)}
            aria-current={m.mode === mode || undefined}
            leftSection={
              <div className="mode-icon" data-color={m.color}>
                <m.icon size={15} />
              </div>
            }
            rightSection={
              m.mode === mode ? <IconCheck size={15} color="var(--mantine-color-indigo-6)" /> : null
            }
            py={8}
          >
            <Text size="sm" fw={550} lh={1.3}>
              {m.label}
            </Text>
            <Text size="xs" c="var(--app-text-3)" lh={1.35}>
              {m.help}
            </Text>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
