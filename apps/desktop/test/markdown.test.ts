import { MantineProvider } from "@mantine/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/renderer/src/components/Markdown";

const html = (text: string) =>
  renderToStaticMarkup(
    createElement(MantineProvider, null, createElement(Markdown, { text, onLink: () => {} })),
  );

describe("answer Markdown", () => {
  it("renders code blocks, lists, links and emphasis", () => {
    const out = html(
      "Use **this**:\n\n```ts\nconst a = 1 < 2;\n```\n\n- [Docs](https://example.org/a)\n- `npm test`",
    );
    expect(out).toContain("<strong>this</strong>");
    expect(out).toContain('<pre class="md-code" data-lang="ts"><code>const a = 1 &lt; 2;</code></pre>');
    expect(out).toContain('<a href="https://example.org/a"');
    expect(out).toMatch(/<li>.*npm test.*<\/li>/);
  });
  it("never renders HTML from the text, and drops links that are not web addresses", () => {
    const out = html('<img src=x onerror="alert(1)"> [click](javascript:alert(1))');
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img");
    expect(out).not.toContain('href="javascript');
  });
});
