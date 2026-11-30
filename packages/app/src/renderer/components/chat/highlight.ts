import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

const EXT_LANG: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".json": "json",
  ".jsonc": "json",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".css": "css",
  ".scss": "css",
  ".html": "xml",
  ".htm": "xml",
  ".xml": "xml",
  ".svg": "xml",
  ".md": "markdown",
  ".markdown": "markdown",
  ".sql": "sql",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".swift": "swift",
  ".diff": "diff",
  ".patch": "diff",
  ".toml": "ini",
  ".ini": "ini",
  ".cfg": "ini",
  ".env": "ini",
};

/** Files above this size skip syntax highlighting so opening stays instant. */
const HIGHLIGHT_LIMIT_CHARS = 200_000;

export function languageForFile(name: string, ext: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "dockerfile";
  return EXT_LANG[ext.toLowerCase()];
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Splits highlighted HTML (whose `<span>`s may span multiple lines, e.g. block comments) into
 * independent per-line HTML strings with balanced open/close tags on every line. */
export function splitHighlightedLines(html: string): string[] {
  const rawLines = html.split("\n");
  const openTags: string[] = [];
  return rawLines.map((line) => {
    const prefix = openTags.join("");
    const tagRe = /<\/?span(?:\s+[^>]*)?>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(line)) !== null) {
      if (m[0].startsWith("</")) openTags.pop();
      else openTags.push(m[0]);
    }
    const suffix = "</span>".repeat(openTags.length);
    return prefix + line + suffix;
  });
}

/** Returns one HTML string per source line (syntax-highlighted when a known language fits the cap). */
export function highlightLines(content: string, name: string, ext: string): string[] {
  const normalized = content.replace(/\r\n?/g, "\n");
  const lang = languageForFile(name, ext);
  if (!lang || normalized.length > HIGHLIGHT_LIMIT_CHARS) {
    return normalized.split("\n").map(escapeHtml);
  }
  try {
    const html = hljs.highlight(normalized, { language: lang, ignoreIllegals: true }).value;
    return splitHighlightedLines(html);
  } catch {
    return normalized.split("\n").map(escapeHtml);
  }
}
