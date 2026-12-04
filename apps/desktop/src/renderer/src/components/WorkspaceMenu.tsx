import { Button, Menu, Text, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconFolder, IconFolderOpen, IconHome } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { call } from "../api";
import { useStore } from "../store";

interface Workspace {
  workspaceDir: string | null;
  effective: string;
}

const short = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

/**
 * The folder the agent's commands and file tools work in, like the folder a terminal opens in. Picked with a native
 * dialog in main; without a choice it is the home folder.
 */
export function WorkspaceMenu() {
  const projectId = useStore((s) => s.projectId);
  const [ws, setWs] = useState<Workspace | null>(null);

  useEffect(() => {
    call<Workspace>("projects:workspace", { projectId }).then(setWs, () => setWs(null));
  }, [projectId]);

  const pick = async (clear = false) => {
    try {
      const r = await call<Workspace | null>("projects:pickWorkspace", {
        projectId,
        ...(clear ? { clear } : {}),
      });
      if (r) setWs(r);
    } catch (e) {
      notifications.show({
        title: "Could not set the folder",
        message: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""),
        color: "red",
      });
    }
  };

  if (!ws) return null;
  const label = ws.workspaceDir ? short(ws.workspaceDir) : "Home";
  return (
    <Menu position="top-start" width={300} offset={6} withinPortal>
      <Menu.Target>
        <Tooltip label={`Commands and files: ${ws.effective}`} openDelay={400}>
          <Button
            size="compact-xs"
            variant="subtle"
            color="gray"
            leftSection={<IconFolder size={13} />}
            // The visible name must be part of the accessible name; the full path is in the tooltip and the menu.
            aria-label={`${label} (working folder)`}
            data-testid="workspace-menu"
            maw={180}
          >
            <Text span size="xs" truncate>
              {label}
            </Text>
          </Button>
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown p={4}>
        <Text size="xs" c="var(--app-text-3)" px={10} pt={6} pb={4} lh={1.4}>
          The agent runs commands and edits files in this folder. The mode decides whether it asks first.
        </Text>
        <Text size="xs" px={10} pb={6} className="selectable" style={{ wordBreak: "break-all" }}>
          {ws.effective}
        </Text>
        <Menu.Item leftSection={<IconFolderOpen size={15} />} onClick={() => pick()}>
          Choose folder…
        </Menu.Item>
        {ws.workspaceDir && (
          <Menu.Item leftSection={<IconHome size={15} />} onClick={() => pick(true)}>
            Use home folder
          </Menu.Item>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}
