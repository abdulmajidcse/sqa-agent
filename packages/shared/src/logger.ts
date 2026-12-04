import { baseRedactor, type Redactor } from "./redaction";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  runId?: string;
  caseId?: string;
  stepId?: string;
  agentState?: string;
  tool?: string;
  durationMs?: number;
  result?: string;
  providerRequestId?: string;
  retryCount?: number;
  errorClassification?: string;
  [key: string]: unknown;
}

export interface LogRecord extends LogFields {
  ts: string;
  level: LogLevel;
  msg: string;
  component: string;
}

export type LogSink = (record: LogRecord) => void;

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(component: string, fields?: LogFields): Logger;
}

export function createLogger(options: {
  component: string;
  sinks?: LogSink[];
  level?: LogLevel;
  redactor?: Redactor;
  base?: LogFields;
}): Logger {
  const sinks = options.sinks ?? [(r) => process.stdout.write(`${JSON.stringify(r)}\n`)];
  const min = LEVELS[options.level ?? "info"];
  const redactor = options.redactor ?? baseRedactor;
  const write = (level: LogLevel, msg: string, fields?: LogFields) => {
    if (LEVELS[level] < min) return;
    const record = redactor.value({
      ts: new Date().toISOString(),
      level,
      component: options.component,
      msg,
      ...options.base,
      ...fields,
    }) as LogRecord;
    for (const sink of sinks) sink(record);
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
    child: (component, fields) =>
      createLogger({
        ...options,
        component: `${options.component}.${component}`,
        base: { ...options.base, ...fields },
      }),
  };
}

export const silentLogger: Logger = createLogger({ component: "silent", sinks: [] });
