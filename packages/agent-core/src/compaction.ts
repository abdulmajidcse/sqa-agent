import type { AgentMessage, Attachment } from "@sqa/shared";

/** Characters a message adds to the model's input. Image bytes count as a fixed amount, not their base64 length. */
export function messageChars(m: AgentMessage): number {
  let images = 0;
  const text = JSON.stringify(m, (k, v) => {
    if (k === "data" && typeof v === "string" && v.length > 1000) {
      images++;
      return "";
    }
    return v;
  });
  return text.length + images * 6000;
}

const NAG = "Continue by calling a tool.";

/**
 * Shrinks a long history: keeps the first message (the goal and its files) and the newest turns, and replaces
 * everything between with one note built from what was said and done there. The kept tail starts with an assistant
 * turn, so every tool result still follows its call. Returns undefined when there is nothing worth compacting.
 *
 * `runState` describes the plan as it stands; the note adds the user's messages, the agent's remarks and the actions
 * from the compacted part, and carries over any files attached there.
 */
export function compactHistory(
  messages: AgentMessage[],
  opts: { maxChars: number; keepChars: number; runState: string },
): AgentMessage[] | undefined {
  const sizes = messages.map(messageChars);
  if (sizes.reduce((a, b) => a + b, 0) <= opts.maxChars) return undefined;
  let cut = -1;
  let tail = 0;
  for (let i = messages.length - 1; i >= 2; i--) {
    tail += sizes[i]!;
    if (messages[i]!.role !== "assistant") continue;
    if (tail > opts.keepChars && cut !== -1) break;
    cut = i;
  }
  if (cut < 2) return undefined;
  const dropped = messages.slice(1, cut);
  const said: string[] = [];
  const actions: string[] = [];
  const attachments: Attachment[] = [];
  for (const m of dropped) {
    if (m.role === "user") {
      if (!m.content.startsWith(NAG)) said.push(`- User: ${clip(m.content, 3000)}`);
      attachments.push(...(m.attachments ?? []));
    } else if (m.role === "assistant") {
      if (m.text) said.push(`- You: ${clip(m.text, 400)}`);
      for (const c of m.toolCalls ?? [])
        actions.push(`${c.name} ${clip(JSON.stringify(c.arguments ?? {}), 160)}`);
    } else
      for (const r of m.results) if (!r.ok) actions.push(`  ↳ ${r.name} failed: ${clip(r.error ?? "", 200)}`);
  }
  const note: AgentMessage = {
    role: "user",
    content: [
      "Earlier conversation was compacted to keep the context small. Nothing is lost from the plan: the run state below is current, and all recorded results, evidence and discoveries are stored. Element ids from before are invalid; inspect the page again.",
      "",
      "Current plan and progress:",
      opts.runState,
      ...(said.length ? ["", "Messages in the compacted part:", ...said.slice(-40)] : []),
      ...(actions.length ? ["", "Last actions in the compacted part:", ...actions.slice(-40)] : []),
      "",
      "Continue the goal from where you are: work through the planned cases that have no result yet, then call test_finish and control_complete.",
    ].join("\n"),
    ...(attachments.length ? { attachments } : {}),
  };
  return [messages[0]!, note, ...messages.slice(cut)];
}

function clip(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
