import { ActionIcon, Badge, Button, Group, Loader, Text, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArrowBackUp,
  IconArrowLeft,
  IconArrowRight,
  IconHandStop,
  IconLock,
  IconPlus,
  IconRefresh,
  IconRobot,
  IconSearch,
  IconWorld,
  IconX,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { call } from "../api";
import { type Tab, type UserTab, useStore } from "../store";

const clean = (m: string) => m.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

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

function splitUrl(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return { secure: u.protocol === "https:", host: u.host, path: `${u.pathname}${u.search}` };
  } catch {
    return null;
  }
}

function TabStrip({
  tabs,
  editable,
  onSwitch,
  onClose,
  onNew,
}: {
  tabs: (Tab & { loading?: boolean })[];
  editable: boolean;
  onSwitch?: (id: string) => void;
  onClose?: (id: string) => void;
  onNew?: () => void;
}) {
  return (
    <div className="tab-strip" data-testid="tab-strip">
      {tabs.map((t) => (
        <div
          key={t.id}
          className="browser-tab"
          data-active={t.active || undefined}
          data-testid="browser-tab"
          title={t.url}
        >
          <button
            type="button"
            className="browser-tab-main"
            disabled={!editable}
            onClick={() => onSwitch?.(t.id)}
          >
            {t.loading ? (
              <Loader size={10} color="gray" />
            ) : (
              <IconWorld size={12} color="var(--app-text-3)" style={{ flexShrink: 0 }} />
            )}
            <span className="browser-tab-title">{t.title || splitUrl(t.url)?.host || "New tab"}</span>
          </button>
          {editable && (
            <button
              type="button"
              className="browser-tab-close"
              aria-label={`Close ${t.title || "tab"}`}
              onClick={() => onClose?.(t.id)}
            >
              <IconX size={11} />
            </button>
          )}
        </div>
      ))}
      {editable && (
        <Tooltip label="New tab">
          <ActionIcon size={24} variant="subtle" color="gray" aria-label="New tab" onClick={onNew}>
            <IconPlus size={14} />
          </ActionIcon>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * The target page is a native WebContentsView owned by main. This component draws the browser chrome (tabs, address
 * bar, navigation, controller state) and reserves the viewport so main can place the view exactly over it. Modals
 * hide the view, because native views draw above HTML.
 *
 * During a run the chrome shows the agent's tabs read-only. Otherwise it is the user's own browser for the project:
 * tabs, history and an address bar that opens addresses and searches Google for anything else. Pages signed in here
 * stay signed in for the next run, because both share the project's browser profile.
 */
export function BrowserPane({ obscured }: { obscured: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const run = useStore((s) => s.run);
  const projectId = useStore((s) => s.projectId);
  const userTabs = useStore((s) => s.browserTabs);
  const set = useStore((s) => s.set);
  const live = !!run && !run.finished;
  const userControls = live && run.controller === "user";
  // A finished chat shows its last screenshot until the user starts browsing.
  const browsing = !live && userTabs.length > 0;
  const lastShot = useLastShot(run?.finished && !browsing ? run.runId : null);
  const activeUserTab = userTabs.find((t) => t.active);
  const url = live ? run.url : (activeUserTab?.url ?? "");
  const [draft, setDraft] = useState<string | null>(null);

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
  // Native views draw above the page, so hiding the pane must hide the view too.
  useEffect(() => () => void call("browser:bounds", { x: 0, y: 0, width: 0, height: 0, visible: false }), []);

  // The address bar shows the page's address again once the user stops editing or the page changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the draft when the page or tab changes.
  useEffect(() => setDraft(null), [url, activeUserTab?.id, live]);

  const act = async <T,>(p: Promise<T>) => {
    try {
      const tabs = await p;
      if (Array.isArray(tabs)) set({ browserTabs: tabs as UserTab[] });
    } catch (e) {
      notifications.show({ title: "Browser", message: clean((e as Error).message), color: "red" });
    }
  };
  const go = (text: string) => {
    if (!text.trim()) return;
    setDraft(null);
    address.current?.blur();
    void act(call("browser:navigate", { projectId, address: text }));
  };

  const parts = splitUrl(url);
  const canBrowse = !live;
  const shownTabs: (Tab & { loading?: boolean })[] = live ? run.tabs : userTabs;
  const page = live ? undefined : activeUserTab;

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
      {(shownTabs.length > 1 || canBrowse) && (
        <TabStrip
          tabs={shownTabs}
          editable={canBrowse}
          onSwitch={(tabId) => act(call("browser:switchTab", { projectId, tabId }))}
          onClose={(tabId) => act(call("browser:closeTab", { projectId, tabId }))}
          onNew={() => {
            void act(call("browser:newTab", { projectId })).then(() => address.current?.focus());
          }}
        />
      )}
      <div className="panel-header browser-toolbar">
        {live ? (
          <Tooltip
            label={
              userControls ? "You control the browser. The agent waits." : "The agent controls the browser."
            }
          >
            <Badge
              data-testid="controller"
              size="md"
              color={userControls ? "yellow" : "indigo"}
              variant={userControls ? "filled" : "light"}
              leftSection={userControls ? <IconHandStop size={12} /> : <IconRobot size={12} />}
              style={{ flexShrink: 0 }}
            >
              {userControls ? "You are in control" : "Agent in control"}
            </Badge>
          </Tooltip>
        ) : (
          <Group gap={2} wrap="nowrap" style={{ flexShrink: 0 }}>
            <span data-testid="controller" hidden>
              Idle
            </span>
            <ActionIcon
              size={26}
              variant="subtle"
              color="gray"
              aria-label="Back"
              disabled={!page?.canGoBack}
              onClick={() => act(call("browser:history", { projectId, action: "back" }))}
            >
              <IconArrowLeft size={15} />
            </ActionIcon>
            <ActionIcon
              size={26}
              variant="subtle"
              color="gray"
              aria-label="Forward"
              disabled={!page?.canGoForward}
              onClick={() => act(call("browser:history", { projectId, action: "forward" }))}
            >
              <IconArrowRight size={15} />
            </ActionIcon>
            <ActionIcon
              size={26}
              variant="subtle"
              color="gray"
              aria-label={page?.loading ? "Stop" : "Reload"}
              disabled={!page}
              onClick={() =>
                act(call("browser:history", { projectId, action: page?.loading ? "stop" : "reload" }))
              }
            >
              {page?.loading ? <IconX size={15} /> : <IconRefresh size={15} />}
            </ActionIcon>
          </Group>
        )}
        <form
          className="address-bar selectable"
          data-testid="address-bar"
          data-editable={canBrowse || undefined}
          onSubmit={(e) => {
            e.preventDefault();
            go(draft ?? "");
          }}
        >
          {draft !== null ? (
            <IconSearch size={12} color="var(--app-text-3)" style={{ flexShrink: 0 }} />
          ) : parts?.secure ? (
            <IconLock size={12} color="var(--mantine-color-teal-6)" style={{ flexShrink: 0 }} />
          ) : (
            <IconWorld size={12} color="var(--app-text-3)" style={{ flexShrink: 0 }} />
          )}
          {canBrowse ? (
            <input
              ref={address}
              aria-label="Address"
              className="address-input"
              spellCheck={false}
              autoComplete="off"
              placeholder="Search Google or type an address"
              value={draft ?? (parts ? url : "")}
              onFocus={(e) => {
                setDraft(parts ? url : "");
                requestAnimationFrame(() => e.target.select());
              }}
              onBlur={() => setDraft(null)}
              onChange={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setDraft(null);
                  e.currentTarget.blur();
                }
              }}
            />
          ) : (
            <Text size="xs" truncate>
              {parts ? (
                <>
                  <span style={{ color: "var(--app-text)" }}>{parts.host}</span>
                  <span style={{ color: "var(--app-text-3)" }}>{parts.path}</span>
                </>
              ) : (
                <span style={{ color: "var(--app-text-3)" }}>about:blank</span>
              )}
            </Text>
          )}
        </form>
      </div>
      {userControls && run.userInput?.kind !== "credentials" && (
        <div className="takeover-banner">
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
                  note:
                    run.userInput?.kind === "allow_host"
                      ? "the user did not allow this site"
                      : "user could not complete the step",
                })
              }
            >
              {run.userInput?.kind === "allow_host" ? "Don't allow" : "Could not complete"}
            </Button>
            <Button
              size="xs"
              color="dark"
              leftSection={<IconArrowBackUp size={14} />}
              onClick={() => call("control:return", { runId: run.runId, completed: true })}
            >
              {run.userInput?.kind === "allow_host" ? "Allow for this run" : "Return control"}
            </Button>
          </Group>
        </div>
      )}
      {userControls && run.userInput?.kind === "credentials" && (
        <span data-testid="user-input-prompt" hidden>
          {run.userInput.prompt}
        </span>
      )}
      <div
        ref={ref}
        style={{ flex: 1, position: "relative", minHeight: 0 }}
        className={live || browsing ? undefined : "browser-empty"}
      >
        {!live && !browsing && lastShot && (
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
        {!live && !browsing && !lastShot && (
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>
            <div style={{ textAlign: "center", maxWidth: 320 }}>
              <div className="empty-icon">
                <IconWorld size={22} stroke={1.6} />
              </div>
              <Text size="sm" fw={600} mt={10}>
                Your browser
              </Text>
              <Text size="xs" c="var(--app-text-3)" mt={4} lh={1.5}>
                Browse here like in any browser, with or without a chat. Sign in to your site if you like; the
                agent picks up where you are. Runs show here live, and you can take over at any time.
              </Text>
              {canBrowse && (
                <Button
                  size="xs"
                  variant="light"
                  mt={12}
                  leftSection={<IconSearch size={13} />}
                  onClick={() => address.current?.focus()}
                >
                  Search or type an address
                </Button>
              )}
            </div>
          </div>
        )}
        {page?.error && (
          <div className="page-error" data-testid="page-error">
            <Text size="sm" fw={600}>
              This page didn’t load
            </Text>
            <Text size="xs" c="var(--app-text-3)">
              {page.error}
            </Text>
          </div>
        )}
      </div>
    </div>
  );
}
