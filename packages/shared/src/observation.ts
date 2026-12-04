import { z } from "zod";

export const ObservedElement = z.object({
  id: z.string(),
  role: z.string(),
  name: z.string(),
  tag: z.string(),
  inputType: z.string().optional(),
  value: z.string().optional(),
  checked: z.boolean().optional(),
  enabled: z.boolean(),
  required: z.boolean().optional(),
  href: z.string().optional(),
  formId: z.string().optional(),
  options: z.array(z.string()).optional(),
  inViewport: z.boolean(),
  sensitive: z.boolean().optional(),
});
export type ObservedElement = z.infer<typeof ObservedElement>;

export const ObservedForm = z.object({
  id: z.string(),
  name: z.string(),
  method: z.string(),
  action: z.string(),
  fieldIds: z.array(z.string()),
  submitIds: z.array(z.string()),
  hasPassword: z.boolean(),
  hasFileInput: z.boolean(),
});
export type ObservedForm = z.infer<typeof ObservedForm>;

export const ObservedTab = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
});
export type ObservedTab = z.infer<typeof ObservedTab>;

export const ObservedProblem = z.object({ kind: z.string(), text: z.string(), url: z.string().optional() });

export const BrowserObservation = z.object({
  url: z.string(),
  title: z.string(),
  visibleText: z.array(z.string()),
  headings: z.array(z.string()),
  elements: z.array(ObservedElement),
  forms: z.array(ObservedForm),
  dialogs: z.array(z.object({ type: z.string(), message: z.string(), handled: z.string() })),
  tabs: z.array(ObservedTab),
  focusedElementId: z.string().optional(),
  scroll: z.object({ x: z.number(), y: z.number(), maxY: z.number() }),
  consoleErrors: z.array(ObservedProblem),
  pageErrors: z.array(ObservedProblem),
  failedRequests: z.array(
    z.object({
      method: z.string(),
      url: z.string(),
      status: z.number().optional(),
      error: z.string().optional(),
    }),
  ),
  blockedRequests: z.array(z.object({ method: z.string(), url: z.string(), reason: z.string() })),
  screenshotReference: z.string().optional(),
  changedElementIds: z.array(z.string()),
  truncated: z.boolean(),
});
export type BrowserObservation = z.infer<typeof BrowserObservation>;
