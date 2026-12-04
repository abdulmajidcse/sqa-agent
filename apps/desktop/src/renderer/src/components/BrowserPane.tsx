import { Badge, Button, Group, Text, Tooltip } from "@mantine/core";
import {
  IconArrowBackUp,
  IconHandStop,
  IconLock,
  IconPlayerPause,
  IconRobot,
  IconWorld,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { call } from "../api";
import { useStore } from "../store";

/**
 * The target page is a native WebContentsView owned by main. This component draws the browser chrome (address bar,
 * tabs, controller state) and reserves the viewport so main can place the view exactly over it. Modals hide the view,
 * because native views draw above HTML.
 */
/** After a run ends the live view is gone; show its last screenshot instead of an empty pane. */
function useLastShot(runId: string | null) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    if (!runId) return;
    let live = true;
    call<{ evidence: { id: string; mimeType: string | null }[] }>("runs:detail", { runId })
      .then((d) => {
        const last = d.evidence.filter((e) => e.mimeType === "image/png").at(-1);
        return last ? call<{ dataUrl: string | null }>("evidence:get", { runId, evidenceId: last.id }) : null;
      })
      .then((r) => live && setSrc(r?.dataUrl ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [runId]);
  return src;
}

export function BrowserPane({ obscured }: { obscured: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const run = useStore((s) => s.run);
  const live = !!run && !run.finished;
  const userControls = live && run.controller === "user";
  const lastShot = useLastShot(run?.finished ? run.runId : null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      void call("browser:bounds", {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
        visible: !obscured && r.width > 0,
      });
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener("resize", report);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [obscured]);

  let secure = false;
  let host = "";
  let path = "";
  try {
    const u = new URL(run?.url ?? "");
    secure = u.protocol === "https:";
    host = u.host;
    path = `${u.pathname}${u.search}`;
  } catch {}

  return (
    <div
      className="panel"
      style={{
        height: "100%",
        borderColor: userControls ? "var(--mantine-color-yellow-5)" : undefined,
        boxShadow: userControls ? "0 0 0 3px var(--mantine-color-yellow-light)" : undefined,
        transition: "box-shadow 160ms ease, border-color 160ms ease",
      }}
    >
      <div className="panel-header" style={{ gap: 10 }}>
        <Tooltip
          label={
            live
              ? userControls
                ? "You control the browser. The agent waits."
                : "The agent controls the browser. Your input is blocked."
              : "No run in progress"
          }
        >
          <Badge
            data-testid="controller"
            size="md"
            color={userControls ? "yellow" : live ? "indigo" : "gray"}
            variant={userControls ? "filled" : "light"}
            leftSection={
              userControls ? (
                <IconHandStop size={12} />
              ) : live ? (
                <IconRobot size={12} />
              ) : (
                <IconPlayerPause size={12} />
              )
            }
            style={{ flexShrink: 0 }}
          >
            {userControls ? "You are in control" : live ? "Agent in control" : "Idle"}
          </Badge>
        </Tooltip>
        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: 26,
            borderRadius: 7,
            background: "var(--app-surface-2)",
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "0 10px",
          }}
          className="selectable"
          data-testid="address-bar"
        >
          {secure ? (
            <IconLock size={12} color="var(--mantine-color-teal-6)" />
          ) : (
            <IconWorld size={12} color="var(--app-text-3)" />
          )}
          <Text size="xs" truncate>
            {host ? (
              <>
                <span style={{ color: "var(--app-text)" }}>{host}</span>
                <span style={{ color: "var(--app-text-3)" }}>{path}</span>
              </>
            ) : (
              <span style={{ color: "var(--app-text-3)" }}>about:blank</span>
            )}
          </Text>
        </div>
        {(run?.tabs.length ?? 0) > 1 && (
          <Badge size="sm" variant="outline" color="gray">
            {run!.tabs.length} tabs
          </Badge>
        )}
      </div>
      {userControls && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "10px 12px",
            background: "var(--mantine-color-yellow-light)",
            borderBottom: "1px solid var(--app-border)",
          }}
        >
          <IconHandStop size={18} color="var(--mantine-color-yellow-8)" style={{ flexShrink: 0 }} />
          <Text size="sm" style={{ flex: 1 }} data-testid="user-input-prompt" lh={1.4}>
            {run.userInput?.prompt ?? "Complete the step in the page below, then return control."}
          </Text>
          <Group gap={6} style={{ flexShrink: 0 }}>
            <Button
              size="xs"
              variant="subtle"
              color="dark"
              onClick={() =>
                call("control:return", {
                  runId: run.runId,
                  completed: false,
                  note: "user could not complete the step",
                })
              }
            >
              Could not complete
            </Button>
            <Button
              size="xs"
              color="dark"
              leftSection={<IconArrowBackUp size={14} />}
              onClick={() => call("control:return", { runId: run.runId, completed: true })}
            >
              Return control
            </Button>
          </Group>
        </div>
      )}
      <div
        ref={ref}
        style={{ flex: 1, position: "relative", minHeight: 0 }}
        className={live ? undefined : "browser-empty"}
      >
        {!live && lastShot && (
          <div style={{ position: "absolute", inset: 0, overflow: "hidden" }}>
            <img
              src={lastShot}
              alt="Last screenshot of the run"
              style={{ width: "100%", display: "block", opacity: 0.92 }}
            />
            <Badge pos="absolute" top={10} right={10} color="dark" variant="filled" size="sm">
              Last screenshot · run finished
            </Badge>
          </div>
        )}
        {!live && !lastShot && (
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
            <div style={{ textAlign: "center" }}>
              <IconWorld size={28} stroke={1.4} color="var(--app-text-3)" />
              <Text size="sm" fw={550} mt={6}>
                Live browser
              </Text>
              <Text size="xs" c="var(--app-text-3)" maw={280} mt={2}>
                The target opens here when a run starts. You and the agent share this browser.
              </Text>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
