import { Code, Text } from "@mantine/core";
import { Fragment, type ReactNode } from "react";

/**
 * A small Markdown renderer for the agent's answers: paragraphs, headings, lists, quotes, fenced code, inline code,
 * bold, italics and links. It builds React elements from text and never injects HTML, so model output cannot run
 * script in the app's renderer. Links call `onLink`; nothing navigates the app window.
 */
export function Markdown({ text, onLink }: { text: string; onLink: (url: string) => void }) {
  return <div className="markdown selectable">{blocks(text, onLink)}</div>;
}

const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : null);

function inline(src: string, onLink: (url: string) => void, key = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  // Order matters: code first (its content is literal), then links, then emphasis.
  const re =
    /(`+)([\s\S]*?)\1|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0;
  let n = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m.index > last) out.push(src.slice(last, m.index));
    const k = `${key}-${n++}`;
    if (m[1]) out.push(<Code key={k}>{m[2]}</Code>);
    else if (m[3] !== undefined) {
      const url = safeUrl(m[4]!);
      out.push(
        url ? (
          <a
            key={k}
            href={url}
            onClick={(e) => {
              e.preventDefault();
              onLink(url);
            }}
            title={url}
          >
            {inline(m[3], onLink, k)}
          </a>
        ) : (
          m[0]
        ),
      );
    } else if (m[5] !== undefined || m[6] !== undefined)
      out.push(<strong key={k}>{inline(m[5] ?? m[6]!, onLink, k)}</strong>);
    else if (m[7] !== undefined) out.push(<em key={k}>{inline(m[7], onLink, k)}</em>);
    else if (m[8]) {
      const url = m[8];
      out.push(
        <a
          key={k}
          href={url}
          onClick={(e) => {
            e.preventDefault();
            onLink(url);
          }}
        >
          {url}
        </a>,
      );
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

function blocks(text: string, onLink: (url: string) => void): ReactNode[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    const k = key++;
    out.push(
      <Text key={`p${k}`} size="sm" lh={1.55} component="p">
        {para.map((l, j) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines of a fixed text; they never reorder.
          <Fragment key={j}>
            {j > 0 && <br />}
            {inline(l, onLink, `p${k}-${j}`)}
          </Fragment>
        ))}
      </Text>,
    );
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = line.match(/^\s*(```|~~~)\s*([\w+-]*)\s*$/);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      i++;
      out.push(
        <pre key={`c${key++}`} className="md-code" data-lang={fence[2] || undefined}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flush();
      const k = key++;
      out.push(
        <Text key={`h${k}`} fw={650} size={heading[1]!.length <= 2 ? "md" : "sm"} mt={6} component="div">
          {inline(heading[2]!, onLink, `h${k}`)}
        </Text>,
      );
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!))
        items.push(lines[i++]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ""));
      const k = key++;
      const children = items.map((it, j) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: items of a fixed text; they never reorder.
        <li key={j}>{inline(it, onLink, `l${k}-${j}`)}</li>
      ));
      out.push(ordered ? <ol key={`l${k}`}>{children}</ol> : <ul key={`l${k}`}>{children}</ul>);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flush();
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) quote.push(lines[i++]!.replace(/^>\s?/, ""));
      out.push(<blockquote key={`q${key++}`}>{blocks(quote.join("\n"), onLink)}</blockquote>);
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}
