// @vitest-environment jsdom
import { h, render } from "preact";
import { expect, test } from "vitest";
import { Markdown, plainText, renderMarkdown } from "../src/renderer/shared/Markdown.js";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

test("remote images render as a plain link, never an <img> that auto-fetches", () => {
  const html = renderMarkdown("![secret](https://evil.example/p.gif?q=leak)");
  expect(html).not.toContain("<img");
  expect(html).toContain('<a href="https://evil.example/p.gif?q=leak">secret</a>');
  // Raw HTML images get the same treatment.
  expect(renderMarkdown('<img src="http://evil.example/x.png">')).not.toContain("<img");
});

test("local-path images drop to alt text", () => {
  const html = renderMarkdown("![shot](/Users/me/a.png)");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<a");
  expect(html).toContain("shot");
});

test("inline raster data: images still render; other data: MIME types are dropped", () => {
  expect(renderMarkdown(`![ok](${PNG})`)).toContain(`<img src="${PNG}"`);
  expect(renderMarkdown("![x](data:image/svg+xml;base64,PHN2Zy8+)")).not.toContain("<img");
  expect(renderMarkdown("![x](data:text/html;base64,PGI+)")).not.toContain("<img");
});

test("no other markup can auto-fetch a remote resource on display", () => {
  const html = renderMarkdown([
    `<img src="${PNG}" srcset="https://evil.example/a.png 2x" sizes="10px">`,
    '<p style="background-image:url(https://evil.example/b)">x</p>',
    "<style>p{background:url(https://evil.example/c)}</style>",
    '<video src="https://evil.example/d.mp4" poster="https://evil.example/e.png"></video>',
    '<audio><source src="https://evil.example/f.mp3"></audio>',
    '<table background="https://evil.example/g.png"><tr><td>t</td></tr></table>',
    '<svg><image href="https://evil.example/h.png"/></svg>',
    '<input type="image" src="https://evil.example/i.png">',
  ].join("\n"));
  expect(html).toContain(`<img src="${PNG}"`);
  expect(html).not.toContain("evil.example");
});

test("script in a report never reaches the page (#1787)", () => {
  const html = renderMarkdown("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)> [a](javascript:alert(1)) <iframe srcdoc='<script>alert(1)</script>'></iframe><p onclick=alert(1)>hi</p>");
  expect(html).not.toMatch(/<script|onerror|onclick|javascript:|<iframe|srcdoc/);
  expect(html).toContain("hi");
});

test("local file:/// anchors keep their href; remote file:// hosts and file:// images are stripped", () => {
  expect(renderMarkdown("[a.ts](file:///Users/me/a.ts#L10-L20)")).toContain('href="file:///Users/me/a.ts#L10-L20"');
  expect(renderMarkdown("[a.ts](file://localhost/Users/me/a.ts)")).toContain('href="file://localhost/Users/me/a.ts"');
  expect(renderMarkdown("[bad](file://evil.example/share/a.ts)")).not.toContain("href=");
  expect(renderMarkdown("![img](file:///Users/me/a.png)")).not.toContain("<img");
});

test("clicking a non-http(s) anchor inside Markdown prevents default navigation", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    render(h(Markdown, { text: "[report](file:///tmp/report.html) and [web](https://example.com)" }), host);
    const links = host.querySelectorAll("a[href]");
    const fileClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    links[0]!.dispatchEvent(fileClick);
    expect(fileClick.defaultPrevented).toBe(true);

    const webClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    links[1]!.dispatchEvent(webClick);
    expect(webClick.defaultPrevented).toBe(false);
  } finally {
    render(null, host);
    host.remove();
  }
});

test("bare GFM autolinks stop before adjacent CJK text or fullwidth punctuation", () => {
  const pr = renderMarkdown("PR：https://github.com/ScenK/Bean/pull/1196（分支 `feat`）");
  expect(pr).toContain('<a href="https://github.com/ScenK/Bean/pull/1196">https://github.com/ScenK/Bean/pull/1196</a>（分支');

  const sentence = renderMarkdown("看这里https://example.com/a_(b)。还有https://example.com/c，以及https://example.com/d的说明");
  expect(sentence).toContain('<a href="https://example.com/a_(b)">https://example.com/a_(b)</a>。');
  expect(sentence).toContain('<a href="https://example.com/c">https://example.com/c</a>，');
  expect(sentence).toContain('<a href="https://example.com/d">https://example.com/d</a>的说明');

  // Trailing ASCII punctuation, `www.` and email links keep marked's own handling.
  expect(renderMarkdown("见https://example.com/a.）")).toContain('<a href="https://example.com/a">https://example.com/a</a>.）');
  expect(renderMarkdown("www.example.com。好")).toContain('<a href="http://www.example.com">www.example.com</a>。好');
  expect(renderMarkdown("写信给 a@example.com，谢谢")).toContain('<a href="mailto:a@example.com">a@example.com</a>，');

  // Explicit Markdown links with Unicode paths are unaffected.
  expect(renderMarkdown("[维基](https://zh.wikipedia.org/wiki/北京)")).toContain('href="https://zh.wikipedia.org/wiki/');
});

test("a preview keeps the words of a Markdown text and none of its marks", () => {
  expect(plainText("## Done\n**Your move:** reply on [#1840](https://example.com)\nwith `1A`\n\n- one\n  - two\n- [ ] a < b"))
    .toBe("Done Your move: reply on #1840 with 1A one two a < b");
});
