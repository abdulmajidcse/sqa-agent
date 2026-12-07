import { Button, Menu, Text } from "@mantine/core";
import { IconCheck, IconChevronDown, IconRobot, IconUsersGroup, type TablerIcon } from "@tabler/icons-react";
import { type AgentSetup, useStore } from "../store";

/** The agent setups the composer offers, in menu order. */
const SETUPS: { agents: AgentSetup; label: string; help: string; icon: TablerIcon }[] = [
  {
    agents: "single",
    label: "One agent",
    help: "A single agent plans, tests and reports.",
    icon: IconRobot,
  },
  {
    agents: "team",
    label: "QA team",
    help: "A planner, an executor and a reviewer take turns: the reviewer, not the agent that ran a case, records its verdict. For testing a site; chats use one agent.",
    icon: IconUsersGroup,
  },
];

/**
 * Agents menu in the composer: one agent or the QA team. Like the model menu, a pick applies only to the chat on
 * screen (its next follow-up) or to the next new chat; other chats keep theirs, and new chats start with one agent.
 * Fixed while a chat runs, since the team is set up when a run starts.
 */
export function AgentsMenu({ disabled }: { disabled?: boolean }) {
  const agents = useStore((s) => (s.run ? s.run.agents : s.agents));
  const pickAgents = useStore((s) => s.pickAgents);
  const current = SETUPS.find((s) => s.agents === agents) ?? SETUPS[0]!;
  const choose = (next: AgentSetup) => pickAgents(next);

  return (
    <Menu position="top-start" width={300} offset={6} withinPortal disabled={disabled}>
      <Menu.Target>
        <Button
          size="compact-xs"
          variant="subtle"
          color={agents === "team" ? "indigo" : "gray"}
          leftSection={<current.icon size={13} />}
          rightSection={<IconChevronDown size={12} />}
          aria-label={`Agents: ${current.label}`}
          data-testid="agents-menu"
          disabled={disabled}
        >
          {current.label}
        </Button>
      </Menu.Target>
      <Menu.Dropdown p={4}>
        <Text
          size="xs"
          fw={600}
          c="var(--app-text-3)"
          tt="uppercase"
          px={10}
          pt={6}
          pb={4}
          style={{ letterSpacing: 0.4 }}
        >
          Agents
        </Text>
        {SETUPS.map((s) => (
          <Menu.Item
            key={s.agents}
            onClick={() => choose(s.agents)}
            aria-current={s.agents === agents || undefined}
            leftSection={
              <div className="mode-icon" data-color={s.agents === "team" ? "indigo" : "gray"}>
                <s.icon size={15} />
              </div>
            }
            rightSection={
              s.agents === agents ? <IconCheck size={15} color="var(--mantine-color-indigo-6)" /> : null
            }
            py={8}
          >
            <Text size="sm" fw={550} lh={1.3}>
              {s.label}
            </Text>
            <Text size="xs" c="var(--app-text-3)" lh={1.35}>
              {s.help}
            </Text>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
