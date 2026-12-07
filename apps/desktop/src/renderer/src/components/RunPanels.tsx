import {
  Badge,
  Button,
  Code,
  Drawer,
  Group,
  Menu,
  Modal,
  RingProgress,
  ScrollArea,
  SegmentedControl,
  SimpleGrid,
  Skeleton,
  Stack,
  Table,
  Tabs,
  Text,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconActivity,
  IconCamera,
  IconChevronDown,
  IconChevronRight,
  IconCompass,
  IconCopy,
  IconExternalLink,
  IconFileCode,
  IconFileTypeDocx,
  IconFileTypeHtml,
  IconFileTypePdf,
  IconJson,
  IconListCheck,
  IconMarkdown,
  IconPhoto,
  IconReportAnalytics,
  IconServer,
  IconTestPipe,
} from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import { call } from "../api";
import { useStore } from "../store";
import { STATUS_META } from "../theme";
import { duration, EmptyState, Kv, StatusBadge, StatusIcon, toolMeta } from "./ui";

interface CaseRow {
  id: string;
  title: string;
  objective: string;
  expected: string;
  status: string | null;
  priority: string;
  severity: string;
  actual: string | null;
  blocker: string | null;
  statusReason: string | null;
  failureClassification: string | null;
  startedAt: string | null;
}
interface StepRow {
  id: string;
  seq: number;
  caseId: string | null;
  tool: string;
  ok: boolean | null;
  policyDecision: string;
  risk: string;
  error: string | null;
  durationMs: number | null;
  reason: string | null;
  arguments: { targetName?: string } | null;
}
interface EvidenceRow {
  id: string;
  caseId: string | null;
  type: string;
  title: string;
  contentHash: string;
  redaction: string;
  storagePath: string | null;
  mimeType: string | null;
  createdAt: string;
}
interface RunDetail {
  id: string;
  goal: string;
  state: string;
  scope: string;
  effectiveEnvironmentKind: string;
  providerLabel: string;
  summary: string | null;
  failureReason: string | null;
  startedAt: string;
  endedAt: string | null;
  stepCount: number;
  cases: CaseRow[];
  steps: StepRow[];
  evidence: EvidenceRow[];
  discoveries: { id: string; kind: string; title: string; detail?: string | null; verification: string }[];
  reports: { format: string; storagePath: string }[];
}

const ORDER = ["PASS", "FAIL", "BLOCKED", "INCONCLUSIVE", "SKIPPED", "NOT_TESTED", "RUNNING", "PLANNED"];
const caseStatus = (c: CaseRow) => c.status ?? (c.startedAt ? "RUNNING" : "PLANNED");

function useRunDetail() {
  const viewRunId = useStore((s) => s.viewRunId);
  const planVersion = useStore((s) => s.run?.planVersion ?? 0);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: planVersion is the refresh trigger.
  useEffect(() => {
    if (!viewRunId) return setDetail(null);
    let stale = false;
    // Coalesce bursts of updates into one fetch.
    const t = setTimeout(() => {
      call<RunDetail>("runs:detail", { runId: viewRunId })
        .then((d) => !stale && setDetail(d))
        .catch(() => undefined);
    }, 120);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [viewRunId, planVersion]);
  return detail && detail.id === viewRunId ? detail : viewRunId ? undefined : null;
}

/** Lazily fetched screenshot (data URL) for an evidence id. */
const shotCache = new Map<string, Promise<string | null>>();
function useShot(runId: string, ev: EvidenceRow | undefined) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (ev?.mimeType !== "image/png") return;
    const key = `${runId}/${ev.id}`;
    if (!shotCache.has(key))
      shotCache.set(
        key,
        call<{ dataUrl: string | null }>("evidence:get", { runId, evidenceId: ev.id })
          .then((r) => r.dataUrl)
          .catch(() => null),
      );
    let live = true;
    shotCache.get(key)!.then((s) => live && setSrc(s));
    return () => {
      live = false;
    };
  }, [runId, ev]);
  return src;
}

function Thumb({ runId, ev, onOpen }: { runId: string; ev: EvidenceRow; onOpen: (ev: EvidenceRow) => void }) {
  const src = useShot(runId, ev);
  return (
    <button
      type="button"
      className="evidence-thumb"
      onClick={() => onOpen(ev)}
      style={{ padding: 0, textAlign: "left" }}
    >
      {src ? <img src={src} alt={ev.title} /> : <Skeleton style={{ aspectRatio: "16 / 10" }} radius={0} />}
      <div style={{ padding: "6px 8px" }}>
        <Text size="xs" fw={500} truncate>
          {ev.title}
        </Text>
        {ev.redaction.startsWith("sensitive_fields_masked") && (
          <Text size="xs" c="var(--app-text-3)">
            Sensitive fields masked
          </Text>
        )}
      </div>
    </button>
  );
}

function Viewer({ runId, ev, onClose }: { runId: string; ev: EvidenceRow | null; onClose: () => void }) {
  const src = useShot(runId, ev ?? undefined);
  return (
    <Modal opened={!!ev} onClose={onClose} size="80%" title={ev?.title}>
      {ev && (
        <Stack gap="sm">
          {src ? (
            <img
              src={src}
              alt={ev.title}
              style={{ width: "100%", borderRadius: 8, border: "1px solid var(--app-border)" }}
            />
          ) : (
            <Skeleton h={400} />
          )}
          <Group gap="lg">
            <Kv k="SHA-256">
              <Code>{ev.contentHash.slice(0, 24)}…</Code>
            </Kv>
            <Kv k="Redaction">{ev.redaction.replaceAll("_", " ")}</Kv>
            <Kv k="Captured">{new Date(ev.createdAt).toLocaleTimeString()}</Kv>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

function Summary({ d }: { d: RunDetail }) {
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of d.cases) m.set(caseStatus(c), (m.get(caseStatus(c)) ?? 0) + 1);
    return m;
  }, [d.cases]);
  const total = d.cases.length;
  const resolved = d.cases.filter((c) => c.status).length;
  const pass = counts.get("PASS") ?? 0;
  const sections = ORDER.filter((k) => counts.get(k)).map((k) => ({
    value: ((counts.get(k) ?? 0) / Math.max(total, 1)) * 100,
    color: STATUS_META[k]?.color === "gray" ? "gray.4" : `${STATUS_META[k]?.color}.6`,
    tooltip: `${STATUS_META[k]?.label}: ${counts.get(k)}`,
  }));
  const elapsed = (d.endedAt ? Date.parse(d.endedAt) : Date.now()) - Date.parse(d.startedAt);
  return (
    <Group
      gap="lg"
      px="md"
      py="sm"
      wrap="nowrap"
      style={{ borderBottom: "1px solid var(--app-border)" }}
      data-testid="totals"
    >
      <RingProgress
        size={72}
        thickness={6}
        roundCaps
        sections={sections.length ? sections : [{ value: 100, color: "gray.2" }]}
        label={
          <Text ta="center" fw={700} fz={13} className="tabular">
            {total ? `${Math.round((pass / total) * 100)}%` : "–"}
          </Text>
        }
      />
      <div style={{ minWidth: 0, flex: 1 }}>
        <Text size="sm" fw={600} truncate className="selectable">
          {d.goal}
        </Text>
        <Group gap={6} mt={6}>
          {ORDER.filter((k) => counts.get(k)).map((k) => (
            <Badge
              key={k}
              color={STATUS_META[k]?.color}
              size="sm"
              leftSection={<StatusIcon status={k} size={12} />}
            >
              {counts.get(k)} {STATUS_META[k]?.label.toLowerCase()}
            </Badge>
          ))}
          {!total && (
            <Text size="xs" c="var(--app-text-3)">
              No cases yet
            </Text>
          )}
        </Group>
      </div>
      <Group gap="lg" wrap="nowrap" style={{ flexShrink: 0 }}>
        <div>
          <div className="eyebrow">Resolved</div>
          <Text fw={650} className="tabular">
            {resolved}/{total}
          </Text>
        </div>
        <div>
          <div className="eyebrow">Steps</div>
          <Text fw={650} className="tabular">
            {d.steps.length}
          </Text>
        </div>
        <div>
          <div className="eyebrow">Duration</div>
          <Text fw={650} className="tabular">
            {duration(elapsed)}
          </Text>
        </div>
      </Group>
    </Group>
  );
}

function CaseDrawer({ d, caseId, onClose }: { d: RunDetail; caseId: string | null; onClose: () => void }) {
  const c = d.cases.find((x) => x.id === caseId);
  const steps = d.steps.filter((s) => s.caseId === caseId);
  const shots = d.evidence.filter((e) => e.caseId === caseId && e.mimeType === "image/png");
  const [viewing, setViewing] = useState<EvidenceRow | null>(null);
  return (
    <Drawer
      opened={!!c}
      onClose={onClose}
      position="right"
      size={520}
      title={
        c && (
          <Group gap={8}>
            <StatusBadge status={caseStatus(c)} />
            <Badge variant="outline" color="gray" size="sm">
              {c.priority}
            </Badge>
          </Group>
        )
      }
      overlayProps={{ backgroundOpacity: 0.2 }}
    >
      {c && (
        <Stack gap="md">
          <Text fw={650} size="lg" lh={1.3} className="selectable">
            {c.title}
          </Text>
          <Stack gap={6}>
            <Kv k="Objective">{c.objective}</Kv>
            <Kv k="Expected">{c.expected}</Kv>
            {c.actual && <Kv k="Actual">{c.actual}</Kv>}
            {c.blocker && <Kv k="Blocker">{c.blocker}</Kv>}
            {c.statusReason && <Kv k="Reason">{c.statusReason}</Kv>}
            {c.failureClassification && (
              <Kv k="Classified">{c.failureClassification.replaceAll("_", " ").toLowerCase()}</Kv>
            )}
          </Stack>
          {shots.length > 0 && (
            <div>
              <div className="eyebrow" style={{ marginBottom: 6 }}>
                Evidence
              </div>
              <SimpleGrid cols={2} spacing="xs">
                {shots.map((e) => (
                  <Thumb key={e.id} runId={d.id} ev={e} onOpen={setViewing} />
                ))}
              </SimpleGrid>
            </div>
          )}
          <div>
            <div className="eyebrow" style={{ marginBottom: 6 }}>
              Steps
            </div>
            {steps.length === 0 && (
              <Text size="sm" c="var(--app-text-3)">
                No browser steps were attributed to this case.
              </Text>
            )}
            {steps.map((s) => {
              const m = toolMeta(s.tool);
              return (
                <Group key={s.id} gap={8} wrap="nowrap" py={4} align="flex-start">
                  <Text size="xs" c="var(--app-text-3)" w={28} className="tabular" pt={2}>
                    #{s.seq}
                  </Text>
                  <m.icon size={14} stroke={1.8} style={{ marginTop: 3, flexShrink: 0 }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <Text size="sm">
                      {m.verb}
                      {s.arguments?.targetName ? ` “${s.arguments.targetName}”` : ""}
                    </Text>
                    {(s.error || s.reason) && (
                      <Text size="xs" c={s.error ? "red" : "var(--app-text-3)"}>
                        {s.error ?? s.reason}
                      </Text>
                    )}
                  </div>
                  {s.policyDecision !== "allow" && (
                    <Badge size="xs" color={s.policyDecision === "deny" ? "orange" : "yellow"}>
                      {s.policyDecision.replace("_", " ")}
                    </Badge>
                  )}
                </Group>
              );
            })}
          </div>
        </Stack>
      )}
      <Viewer runId={d.id} ev={viewing} onClose={() => setViewing(null)} />
    </Drawer>
  );
}

function CasesTab({ d }: { d: RunDetail }) {
  const selected = useStore((s) => s.selectedCaseId);
  const set = useStore((s) => s.set);
  const [filter, setFilter] = useState("all");
  const cases = d.cases.filter(
    (c) =>
      filter === "all" || (filter === "issues" ? ["FAIL", "BLOCKED"].includes(c.status ?? "") : !c.status),
  );
  if (!d.cases.length)
    return (
      <EmptyState icon={IconListCheck} title="No test cases yet">
        The agent plans cases as it explores. They appear here with their status as they run.
      </EmptyState>
    );
  return (
    <>
      <Group px="sm" py={6} justify="space-between" style={{ borderBottom: "1px solid var(--app-border)" }}>
        <SegmentedControl
          size="xs"
          value={filter}
          onChange={setFilter}
          data={[
            { value: "all", label: `All ${d.cases.length}` },
            {
              value: "issues",
              label: `Issues ${d.cases.filter((c) => ["FAIL", "BLOCKED"].includes(c.status ?? "")).length}`,
            },
            { value: "open", label: `Open ${d.cases.filter((c) => !c.status).length}` },
          ]}
        />
      </Group>
      <div data-testid="cases">
        {cases.map((c) => (
          <button
            type="button"
            key={c.id}
            className="case-row"
            data-status={caseStatus(c)}
            data-selected={selected === c.id}
            onClick={() => set({ selectedCaseId: c.id })}
          >
            <StatusIcon status={caseStatus(c)} />
            <div style={{ minWidth: 0 }}>
              <Text size="sm" fw={500} truncate>
                {c.title}
              </Text>
              {(c.actual || c.blocker || c.statusReason) && (
                <Text size="xs" c={c.status === "FAIL" ? "red" : "var(--app-text-3)"} truncate>
                  {c.actual ?? c.blocker ?? c.statusReason}
                </Text>
              )}
            </div>
            <Group gap={6} wrap="nowrap">
              <Badge size="xs" variant="outline" color="gray">
                {c.priority}
              </Badge>
              <IconChevronRight size={14} color="var(--app-text-3)" />
            </Group>
          </button>
        ))}
      </div>
      <CaseDrawer d={d} caseId={selected} onClose={() => set({ selectedCaseId: null })} />
    </>
  );
}

function EvidenceTab({ d }: { d: RunDetail }) {
  const [viewing, setViewing] = useState<EvidenceRow | null>(null);
  const shots = d.evidence.filter((e) => e.mimeType === "image/png");
  const other = d.evidence.filter((e) => e.mimeType !== "image/png" && e.type !== "visual_diff");
  if (!d.evidence.length)
    return (
      <EmptyState icon={IconCamera} title="No evidence yet">
        Screenshots, assertions, console and network captures appear here, each with a content hash.
      </EmptyState>
    );
  return (
    <Stack gap="md" p="sm">
      {shots.length > 0 && (
        <SimpleGrid cols={{ base: 2, md: 3, lg: 4 }} spacing="sm">
          {shots.map((e) => (
            <Thumb key={e.id} runId={d.id} ev={e} onOpen={setViewing} />
          ))}
        </SimpleGrid>
      )}
      {other.length > 0 && (
        <Table fz="xs" verticalSpacing={5} highlightOnHover>
          <Table.Tbody>
            {other.map((e) => (
              <Table.Tr key={e.id}>
                <Table.Td w={110}>
                  <Badge size="xs" variant="outline" color="gray">
                    {e.type.replaceAll("_", " ")}
                  </Badge>
                </Table.Td>
                <Table.Td>{e.title}</Table.Td>
                <Table.Td w={120}>
                  <Code fz={10.5}>{e.contentHash.slice(0, 12)}</Code>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <VisualReview d={d} onOpen={setViewing} />
      <Viewer runId={d.id} ev={viewing} onClose={() => setViewing(null)} />
    </Stack>
  );
}

interface VisualComparison {
  evidenceId: string;
  name: string;
  path: string;
  viewport: string;
  outcome: "baseline_created" | "match" | "changed" | "size_changed";
  diffRatio: number;
  screenshotEvidenceId: string | null;
  diffEvidenceId: string | null;
  acceptable: boolean;
  isBaseline: boolean;
}

const VISUAL_OUTCOME: Record<VisualComparison["outcome"], { label: string; color: string }> = {
  baseline_created: { label: "New baseline", color: "gray" },
  match: { label: "Matches", color: "teal" },
  changed: { label: "Changed", color: "orange" },
  size_changed: { label: "Size changed", color: "orange" },
};

/**
 * Visual comparisons of the run. A changed view can be accepted: the run's screenshot becomes the project baseline
 * for that view, so later runs compare against it. Nothing is accepted automatically.
 */
function VisualReview({ d, onOpen }: { d: RunDetail; onOpen: (ev: EvidenceRow) => void }) {
  const [items, setItems] = useState<VisualComparison[]>([]);
  const [confirming, setConfirming] = useState<VisualComparison | null>(null);
  const [busy, setBusy] = useState(false);
  const count = d.evidence.filter((e) => e.type === "visual_diff").length;
  const load = () => call<VisualComparison[]>("visual:list", { runId: d.id }).then(setItems);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the run or its evidence changes.
  useEffect(() => {
    if (count) void load();
  }, [d.id, count]);
  if (!items.length) return null;
  const byId = (id: string | null) => (id ? d.evidence.find((e) => e.id === id) : undefined);

  const accept = async (v: VisualComparison) => {
    setBusy(true);
    try {
      await call("visual:accept", { runId: d.id, evidenceId: v.evidenceId });
      notifications.show({
        title: "Baseline updated",
        message: `Later runs compare "${v.name}" (${v.viewport}) against this screenshot.`,
        color: "teal",
      });
      await load();
    } catch (e) {
      notifications.show({
        title: "Could not update the baseline",
        message: (e as Error).message,
        color: "red",
      });
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  return (
    <Stack gap={6} data-testid="visual-review">
      <Text className="eyebrow">Visual comparisons</Text>
      <Table fz="xs" verticalSpacing={5}>
        <Table.Tbody>
          {items.map((v) => {
            const meta = VISUAL_OUTCOME[v.outcome];
            const shot = byId(v.screenshotEvidenceId);
            const diff = byId(v.diffEvidenceId);
            return (
              <Table.Tr key={v.evidenceId} data-outcome={v.outcome} data-baseline={v.isBaseline}>
                <Table.Td>
                  <Text size="xs" fw={550}>
                    {v.name}
                  </Text>
                  <Text size="xs" c="var(--app-text-3)">
                    {v.path} · {v.viewport}
                  </Text>
                </Table.Td>
                <Table.Td w={150}>
                  <Group gap={4} wrap="nowrap">
                    <Badge size="xs" color={meta.color}>
                      {meta.label}
                    </Badge>
                    {(v.outcome === "changed" || v.outcome === "size_changed") && (
                      <Text size="xs" c="var(--app-text-3)" className="tabular">
                        {(v.diffRatio * 100).toFixed(v.diffRatio < 0.01 ? 2 : 1)}%
                      </Text>
                    )}
                  </Group>
                </Table.Td>
                <Table.Td w={250}>
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    {shot && (
                      <Button size="compact-xs" variant="subtle" onClick={() => onOpen(shot)}>
                        Screenshot
                      </Button>
                    )}
                    {diff && (
                      <Button size="compact-xs" variant="subtle" onClick={() => onOpen(diff)}>
                        Diff
                      </Button>
                    )}
                    {v.isBaseline ? (
                      <Badge size="xs" variant="outline" color="teal">
                        Current baseline
                      </Badge>
                    ) : (
                      v.acceptable && (
                        <Button
                          size="compact-xs"
                          variant="light"
                          onClick={() => setConfirming(v)}
                          aria-label={`Accept as baseline: ${v.name} (${v.viewport})`}
                        >
                          Accept as baseline
                        </Button>
                      )
                    )}
                  </Group>
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      <Modal
        opened={!!confirming}
        onClose={() => setConfirming(null)}
        title={<Text fw={650}>Accept new baseline?</Text>}
        size={440}
      >
        {confirming && (
          <Stack gap="md">
            <Text size="sm">
              The screenshot of “{confirming.name}” ({confirming.path}, {confirming.viewport}) from this run
              replaces the stored baseline. Later runs report differences against it. Only accept it if this
              is how the page should look.
            </Text>
            <Group justify="flex-end" gap="xs">
              <Button variant="default" onClick={() => setConfirming(null)}>
                Cancel
              </Button>
              <Button loading={busy} onClick={() => accept(confirming)}>
                Accept baseline
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}

function DiscoveriesTab({ d }: { d: RunDetail }) {
  if (!d.discoveries.length)
    return (
      <EmptyState icon={IconCompass} title="Nothing discovered yet">
        Pages, forms, states and transitions the agent finds are listed here and linked to the cases that
        cover them.
      </EmptyState>
    );
  return (
    <Stack gap={0}>
      {d.discoveries.map((x) => (
        <Group
          key={x.id}
          gap={10}
          px="sm"
          py={8}
          wrap="nowrap"
          style={{ borderBottom: "1px solid var(--app-border)" }}
        >
          <Badge size="sm" variant="light" color="cyan" w={86} style={{ flexShrink: 0 }}>
            {x.kind}
          </Badge>
          <div style={{ minWidth: 0, flex: 1 }}>
            <Text size="sm" truncate>
              {x.title}
            </Text>
            {x.detail && (
              <Text size="xs" c="var(--app-text-3)" truncate>
                {x.detail}
              </Text>
            )}
          </div>
          <Badge size="xs" color={x.verification === "verified" ? "teal" : "gray"}>
            {x.verification}
          </Badge>
        </Group>
      ))}
    </Stack>
  );
}

function StepsTab({ d }: { d: RunDetail }) {
  if (!d.steps.length) return <EmptyState icon={IconActivity} title="No steps yet" />;
  return (
    <Table fz="xs" verticalSpacing={4} highlightOnHover stickyHeader>
      <Table.Thead>
        <Table.Tr>
          <Table.Th w={44}>#</Table.Th>
          <Table.Th>Action</Table.Th>
          <Table.Th w={80}>Risk</Table.Th>
          <Table.Th w={120}>Policy</Table.Th>
          <Table.Th w={80}>Result</Table.Th>
          <Table.Th w={70} ta="right">
            Time
          </Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {d.steps.map((s) => (
          <Table.Tr key={s.id}>
            <Table.Td c="var(--app-text-3)" className="tabular">
              {s.seq}
            </Table.Td>
            <Table.Td>
              <Tooltip label={s.tool}>
                <span>
                  {toolMeta(s.tool).verb}
                  {s.arguments?.targetName ? ` “${s.arguments.targetName}”` : ""}
                </span>
              </Tooltip>
            </Table.Td>
            <Table.Td>{s.risk}</Table.Td>
            <Table.Td>
              <Badge
                size="xs"
                color={
                  s.policyDecision === "allow" ? "gray" : s.policyDecision === "deny" ? "orange" : "yellow"
                }
              >
                {s.policyDecision.replace("_", " ")}
              </Badge>
            </Table.Td>
            <Table.Td>
              {s.ok === null ? (
                "…"
              ) : s.ok ? (
                <Text span c="teal" size="xs">
                  ok
                </Text>
              ) : (
                <Tooltip label={s.error} multiline w={300}>
                  <Text span c="red" size="xs">
                    failed
                  </Text>
                </Tooltip>
              )}
            </Table.Td>
            <Table.Td ta="right" className="tabular" c="var(--app-text-3)">
              {s.durationMs !== null ? duration(s.durationMs) : ""}
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function DiagnosticsTab() {
  const [diag, setDiag] = useState<Record<string, unknown> | null>(null);
  useEffect(() => {
    call<Record<string, unknown>>("diagnostics:get").then(setDiag);
  }, []);
  if (!diag) return <Skeleton h={120} m="sm" />;
  return (
    <Stack gap={6} p="sm">
      {Object.entries(diag).map(([k, v]) => (
        <Kv key={k} k={k.replace(/([A-Z])/g, " $1").toLowerCase()}>
          {Array.isArray(v) ? v.join(", ") : String(v ?? "—")}
        </Kv>
      ))}
      <Group mt="xs">
        <Button
          size="xs"
          variant="default"
          leftSection={<IconCopy size={14} />}
          onClick={() => navigator.clipboard.writeText(JSON.stringify(diag, null, 2))}
        >
          Copy diagnostics
        </Button>
      </Group>
    </Stack>
  );
}

function ReportMenu({ d }: { d: RunDetail }) {
  const has = (f: string) => d.reports.some((r) => r.format === f);
  const download = async (format: "pdf" | "docx" | "md") => {
    try {
      const r = await call<{ saved: boolean; name?: string }>("reports:export", { runId: d.id, format });
      if (r.saved) notifications.show({ title: "Report saved", message: r.name, color: "teal" });
    } catch (e) {
      notifications.show({
        title: "Could not save the report",
        message: (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""),
        color: "red",
      });
    }
  };
  const open = (format: "html" | "json" | "junit" | "playwright") =>
    call("reports:open", { runId: d.id, format }).catch((e: Error) =>
      notifications.show({
        title: "Could not open the report",
        message: e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""),
        color: "red",
      }),
    );
  return (
    <Menu position="bottom-end" shadow="md" width={200}>
      <Menu.Target>
        <Button
          size="compact-sm"
          variant={has("html") ? "light" : "subtle"}
          color={has("html") ? "indigo" : "gray"}
          disabled={!d.reports.length}
          leftSection={<IconReportAnalytics size={14} />}
          rightSection={<IconChevronDown size={12} />}
          data-testid="report-menu"
        >
          Report
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item
          leftSection={<IconFileTypeHtml size={15} />}
          rightSection={<IconExternalLink size={12} />}
          disabled={!has("html")}
          onClick={() => open("html")}
        >
          HTML report
        </Menu.Item>
        <Menu.Item leftSection={<IconJson size={15} />} disabled={!has("json")} onClick={() => open("json")}>
          JSON
        </Menu.Item>
        <Menu.Item
          leftSection={<IconFileCode size={15} />}
          disabled={!has("junit")}
          onClick={() => open("junit")}
        >
          JUnit XML
        </Menu.Item>
        <Menu.Divider />
        <Menu.Label>Download</Menu.Label>
        <Menu.Item
          leftSection={<IconFileTypePdf size={15} />}
          disabled={!has("json")}
          onClick={() => download("pdf")}
        >
          PDF
        </Menu.Item>
        <Menu.Item
          leftSection={<IconFileTypeDocx size={15} />}
          disabled={!has("json")}
          onClick={() => download("docx")}
        >
          Word (.docx)
        </Menu.Item>
        <Menu.Item
          leftSection={<IconMarkdown size={15} />}
          disabled={!has("json")}
          onClick={() => download("md")}
        >
          Markdown
        </Menu.Item>
        <Menu.Divider />
        <Menu.Item
          leftSection={<IconTestPipe size={15} />}
          disabled={!has("playwright")}
          onClick={() => open("playwright")}
        >
          Playwright regression test
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

/** Results for the selected run: summary, cases (with a detail drawer), evidence, discoveries, steps, diagnostics. */
const INTERRUPTED = "interrupted: resumable";

interface ResumeInfo {
  steps: number;
  openCases: number;
  unresolvedMutation: { tool: string } | null;
}

/**
 * Offered for a run the app stopped in the middle of. Resuming continues with the same plan and history; if the
 * last action may have changed data, the user must confirm that the agent will check rather than repeat it.
 */
function InterruptedBanner({ d, onResume }: { d: RunDetail; onResume: (runId: string) => Promise<void> }) {
  const [info, setInfo] = useState<ResumeInfo | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bump = useStore((s) => s.set);
  useEffect(() => {
    call<ResumeInfo>("runs:resumeInfo", { runId: d.id }).then(setInfo, () => setInfo(null));
  }, [d.id]);
  const resume = async () => {
    setBusy(true);
    setError(null);
    try {
      await onResume(d.id);
      setConfirm(false);
    } catch (e) {
      setError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    await call("runs:discard", { runId: d.id });
    // Re-select to reload the detail with the closed cases.
    bump({ viewRunId: null });
    setTimeout(() => bump({ viewRunId: d.id }), 0);
  };
  return (
    <div
      data-testid="interrupted-banner"
      style={{
        padding: "10px 12px",
        borderBottom: "1px solid var(--app-border)",
        background: "var(--mantine-color-yellow-light)",
      }}
    >
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <div style={{ minWidth: 0 }}>
          <Text size="sm" fw={600}>
            This run was interrupted
          </Text>
          <Text size="xs" c="var(--app-text-2)">
            {info
              ? `${info.steps} steps ran; ${info.openCases} case${info.openCases === 1 ? "" : "s"} still open.`
              : "The app stopped before it finished."}
          </Text>
        </div>
        <Group gap={6} wrap="nowrap">
          <Button size="xs" variant="default" onClick={discard}>
            Close as not tested
          </Button>
          <Button
            size="xs"
            loading={busy}
            onClick={() => (info?.unresolvedMutation ? setConfirm(true) : resume())}
          >
            Resume
          </Button>
        </Group>
      </Group>
      {error && (
        <Text size="xs" c="red" mt={6}>
          {error}
        </Text>
      )}
      <Modal
        opened={confirm}
        onClose={() => setConfirm(false)}
        title={<Text fw={650}>Resume this run?</Text>}
      >
        <Stack gap="sm">
          <Text size="sm">
            The last action (<Code>{info?.unresolvedMutation?.tool}</Code>) could change data, and the app
            stopped before its outcome was recorded. It may or may not have taken effect.
          </Text>
          <Text size="sm" c="var(--app-text-2)">
            The agent will inspect the page to find out what happened and will not repeat that action.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button onClick={resume} loading={busy}>
              Resume
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
  );
}

export function RunPanels({ onResume }: { onResume: (runId: string) => Promise<void> }) {
  const d = useRunDetail();
  const [tab, setTab] = useState<string | null>("cases");
  return (
    <div className="panel" style={{ height: "100%" }}>
      <Tabs
        value={tab}
        onChange={setTab}
        keepMounted={false}
        style={{ display: "flex", flexDirection: "column", height: "100%" }}
        variant="default"
      >
        <Group gap={0} wrap="nowrap" style={{ borderBottom: "1px solid var(--app-border)" }} pr="xs">
          <Tabs.List style={{ flex: 1, borderBottom: 0 }} px={6}>
            <Tabs.Tab value="cases" leftSection={<IconListCheck size={14} />}>
              Cases{d?.cases.length ? ` · ${d.cases.length}` : ""}
            </Tabs.Tab>
            <Tabs.Tab value="evidence" leftSection={<IconPhoto size={14} />}>
              Evidence{d?.evidence.length ? ` · ${d.evidence.length}` : ""}
            </Tabs.Tab>
            <Tabs.Tab value="discoveries" leftSection={<IconCompass size={14} />}>
              Discoveries
            </Tabs.Tab>
            <Tabs.Tab value="steps" leftSection={<IconActivity size={14} />}>
              Steps
            </Tabs.Tab>
            <Tabs.Tab value="diagnostics" leftSection={<IconServer size={14} />}>
              Diagnostics
            </Tabs.Tab>
          </Tabs.List>
          {d && <ReportMenu d={d} />}
        </Group>
        {d === undefined ? (
          <Stack p="md" gap="sm">
            <Skeleton h={48} />
            <Skeleton h={24} />
            <Skeleton h={24} />
          </Stack>
        ) : d === null && tab !== "diagnostics" ? (
          <EmptyState icon={IconReportAnalytics} title="No run selected">
            Start a run, or pick one from the history in the sidebar.
          </EmptyState>
        ) : (
          <>
            {d && tab !== "diagnostics" && <Summary d={d} />}
            {d?.failureReason === INTERRUPTED && <InterruptedBanner d={d} onResume={onResume} />}
            {d?.failureReason && d.failureReason !== INTERRUPTED && (
              <Text size="xs" c="red" px="md" py={6} style={{ borderBottom: "1px solid var(--app-border)" }}>
                {d.failureReason}
              </Text>
            )}
            <ScrollArea style={{ flex: 1 }} type="hover">
              <Tabs.Panel value="cases">{d && <CasesTab d={d} />}</Tabs.Panel>
              <Tabs.Panel value="evidence">{d && <EvidenceTab d={d} />}</Tabs.Panel>
              <Tabs.Panel value="discoveries">{d && <DiscoveriesTab d={d} />}</Tabs.Panel>
              <Tabs.Panel value="steps">{d && <StepsTab d={d} />}</Tabs.Panel>
              <Tabs.Panel value="diagnostics">
                <DiagnosticsTab />
              </Tabs.Panel>
            </ScrollArea>
          </>
        )}
      </Tabs>
      <span data-testid="run-state" hidden>
        {d?.state}
      </span>
    </div>
  );
}
