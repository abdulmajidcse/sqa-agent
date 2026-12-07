import type { BrowserSession } from "@sqa/browser-runtime";
import type { EvidenceService } from "@sqa/evidence-service";
import type { EnvironmentKind, Logger, Redactor } from "@sqa/shared";
import type { Repositories } from "@sqa/storage";
import type { DiscoveryRecord, TestPlan } from "@sqa/test-domain";

export interface FixtureHandle {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  purpose: string;
  allowedEnvironments: string[];
  allowedDomains: string[];
  requiresConfirmation: boolean;
}

/** Resolves opaque fixture ids to sandboxed file paths. The model never sees paths. */
export interface FixtureResolver {
  list(): Promise<FixtureHandle[]>;
  /** Copies the fixture into the run sandbox and returns the sandbox path. */
  stage(fixtureId: string): Promise<{ path: string; fixture: FixtureHandle }>;
  /** Asks the user to choose a real file; resolves with a fixture registered for this run, or null. */
  requestUserFile(purpose: string, accept: string): Promise<FixtureHandle | null>;
  cleanup(): Promise<string[]>;
}

export interface KnowledgeHit {
  ref: string;
  documentId: string;
  title: string;
  heading: string;
  excerpt: string;
  score: number;
}

export interface KnowledgeRetriever {
  search(query: string, limit: number): Promise<KnowledgeHit[]>;
  section(ref: string): Promise<{ ref: string; title: string; heading: string; content: string } | null>;
}

export interface DownloadAnalyzer {
  analyze(path: string, filename: string, mimeType: string): Promise<Record<string, unknown>>;
}

export interface HumanBridge {
  /** Resolves when the user has answered. `kind` explains why; the user may take control in between. */
  requestUserInput(request: {
    kind: string;
    prompt: string;
  }): Promise<{ completed: boolean; note?: string; secretRef?: string }>;
}

/** Everything a tool handler may touch. Tools receive this; the model never does. */
export interface ToolContext {
  runId: string;
  projectId: string;
  environment: {
    name: string;
    kind: EnvironmentKind;
    effectiveKind: EnvironmentKind;
    baseUrl: string;
    allowedDomains: string[];
    qaRecordPrefixes: string[];
  };
  browser: BrowserSession;
  /** Folder the system tools work in (commands start there; file tools stay inside it). None: system tools are off. */
  workspace?: string;
  /** Aborted when the run is cancelled, so long commands and fetches stop with it. */
  signal: AbortSignal;
  plan: TestPlan;
  discoveries: Map<string, DiscoveryRecord & { detail: string; url?: string | null }>;
  evidence: EvidenceService;
  repos: Repositories;
  redactor: Redactor;
  log: Logger;
  /** Secrets resolved by ref, used only inside handlers (e.g. filling a password). */
  secret(ref: string): Promise<string | undefined>;
  secretRefs: string[];
  fixtures: FixtureResolver;
  knowledge: KnowledgeRetriever;
  downloads: DownloadAnalyzer;
  /** Whether this run captures screenshots; off, evidence tools record the page as text instead (faster). */
  screenshots: boolean;
  /** Project-level visual baselines (created on first comparison, replaced only by the user). */
  baselines?: import("@sqa/evidence-service").VisualBaselines;
  human: HumanBridge;
  /** Current step and case, set by the runtime before each call. */
  step: { id: string; caseId: string | null; seq: number };
  emit(type: string, payload: unknown): Promise<void>;
  /** Count of executed browser/file steps per case (for status rules). */
  stepsForCase(caseId: string): number;
  /** Persists plan changes for a case. */
  persistCase(caseId: string): Promise<void>;
  /** Last observation's elements, to describe targets in approvals and reports. */
  lastObservedName(elementId: string): string | undefined;
  rememberObservation(elements: { id: string; name: string }[]): void;
  finishRequested: boolean;
  completeRequested: { summary: string } | null;
  /**
   * Why the agent may not finish yet, or undefined when it may: cases without a result, or items the goal's brief lists
   * that have no case. Only while it could keep testing (budget left, no wrap-up), and again only after it made
   * progress since the last push-back, so the QA is completed rather than abandoned, but a stuck agent can still stop.
   */
  finishPushback(): string | undefined;
}
