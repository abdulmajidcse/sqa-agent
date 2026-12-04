/** Channel names only (no zod), so the sandboxed preload bundle stays tiny. ipc.ts checks it matches the schemas. */
export const INVOKE_CHANNELS = [
  "app:info",
  "projects:list",
  "projects:create",
  "projects:update",
  "projects:remove",
  "projects:environments",
  "environments:add",
  "environments:update",
  "providers:list",
  "providers:presets",
  "providers:save",
  "providers:test",
  "providers:remove",
  "providers:models",
  "tools:get",
  "tools:set",
  "dataSources:list",
  "dataSources:save",
  "dataSources:remove",
  "knowledge:list",
  "knowledge:ingest",
  "knowledge:approve",
  "knowledge:remove",
  "memory:list",
  "memory:update",
  "memory:remove",
  "visual:list",
  "visual:accept",
  "secrets:set",
  "secrets:list",
  "attachments:pick",
  "attachments:add",
  "attachments:discard",
  "runs:start",
  "runs:cancel",
  "runs:list",
  "runs:detail",
  "runs:approve",
  "runs:resumeInfo",
  "runs:resume",
  "runs:discard",
  "control:return",
  "browser:bounds",
  "reports:open",
  "reports:export",
  "evidence:get",
  "diagnostics:get",
] as const;
export type InvokeChannel = (typeof INVOKE_CHANNELS)[number];

export const EVENT_CHANNELS = ["run:update"] as const;
export type EventChannel = (typeof EVENT_CHANNELS)[number];

/** Longest goal the composer accepts (about 25k tokens); long specs or pasted test plans fit. */
export const MAX_GOAL_LENGTH = 100_000;
/** Files and mentioned documents one goal can carry. */
export const MAX_ATTACHMENTS = 10;
