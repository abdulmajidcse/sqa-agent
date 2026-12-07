/**
 * Items a goal or its attached documents list for testing: a Markdown task list ("- [ ] **H1. Sell through a landing
 * page**") or, without one, list or heading lines that start with an id ("TC-12: Refund an order"). The run checks
 * that every listed item got a case, so a long brief cannot be finished after testing a few of its items.
 */
export interface ChecklistItem {
  /** The item's own id ("H1", "TC-12") when it has one. */
  id?: string;
  title: string;
  /** The indented lines under the item (what to do, what must be true), as plain text. */
  detail: string;
}

const MIN_ITEMS = 3;
const MAX_ITEMS = 300;
const TASK = /^(\s*)(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+(.+)$/;
const MARKED = /^(\s*)(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+|(?=\*\*|__))(.+)$/;
const ID = /^([A-Z]{1,5}-?\d{1,4}[a-z]?)(?:[.:)]|\s+[-–—])?\s+(.+)$/;

const plain = (s: string) =>
  s
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function parse(lines: string[], pattern: RegExp, needId: boolean): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]!);
    if (!m) continue;
    const text = plain(m[2]!);
    const idm = ID.exec(text);
    if (needId && !idm) continue;
    if (text.length < 3) continue;
    const item: ChecklistItem = idm
      ? { id: idm[1]!, title: idm[2]!.replace(/[.:]$/, "").trim(), detail: "" }
      : { title: text.slice(0, 200), detail: "" };
    // The lines indented under it, up to the next line at its own level.
    const indent = m[1]!.length;
    const detail: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (!l.trim()) {
        if (detail.length) break;
        continue;
      }
      if (l.length - l.trimStart().length <= indent) break;
      detail.push(plain(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")));
    }
    item.detail = detail.join(" ").slice(0, 1500);
    const key = (item.id ?? normalize(item.title)).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

export function extractChecklist(texts: string[]): ChecklistItem[] {
  const lines = texts.flatMap((t) => t.split(/\r?\n/));
  const tasks = parse(lines, TASK, false);
  if (tasks.length >= MIN_ITEMS) return tasks.slice(0, MAX_ITEMS);
  const withIds = parse(lines, MARKED, true);
  return withIds.length >= MIN_ITEMS ? withIds.slice(0, MAX_ITEMS) : [];
}

const words = (s: string) =>
  new Set(
    normalize(s)
      .split(" ")
      .filter((w) => w.length > 2),
  );

/** Whether a case title is about this item: it names the item's id, or carries most of the item's words. */
export function coversItem(item: ChecklistItem, caseTitle: string): boolean {
  if (item.id && new RegExp(`(^|[^A-Za-z0-9])${item.id}(?![A-Za-z0-9])`, "i").test(caseTitle)) return true;
  const a = normalize(item.title);
  const b = normalize(caseTitle);
  if (a && b.includes(a)) return true;
  const wa = words(item.title);
  if (wa.size < 2) return false;
  const wb = words(caseTitle);
  return [...wa].filter((w) => wb.has(w)).length / wa.size >= 0.75;
}

export const itemLabel = (i: ChecklistItem) => (i.id ? `${i.id} ${i.title}` : i.title);

/** Listed items no case covers yet. */
export function uncoveredItems(items: ChecklistItem[], caseTitles: string[]): ChecklistItem[] {
  return items.filter((i) => !caseTitles.some((t) => coversItem(i, t)));
}

/**
 * Where the brief asks for the report to be saved ("save the report to qa/report.md", "write the report at
 * ~/Desktop/qa.md"): a Markdown path, if one is named. The caller still checks the path is allowed.
 */
export function requestedReportPath(texts: string[]): string | undefined {
  const re =
    /\b(?:save|write|put|store|export|output)\b[^\n]{0,60}?\breport\b[^\n]{0,40}?\b(?:to|at|in|as|into)\s+[`"']?((?:~|\.{1,2})?[\w./\\~ -]*?[\w-]+\.(?:md|markdown))\b/i;
  for (const t of texts) {
    const m = re.exec(t);
    if (m) return m[1]!.trim();
  }
  return undefined;
}
