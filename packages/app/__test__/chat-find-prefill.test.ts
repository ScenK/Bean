// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { FindBar } from "../src/renderer/components/chat/FindBar.js";

// #1352: a sidebar message hit opens the chat with the find bar filled in. The chat may still be
// loading, so the bar keeps searching until the first match shows up.
const root = document.createElement("div");
afterEach(() => { render(null, root); document.body.innerHTML = ""; });
Range.prototype.getBoundingClientRect ??= () => new DOMRect(); // jsdom has no layout

test("a prefilled query finds the match once the restored transcript renders", async () => {
  document.body.innerHTML = `<div class="bean-chat"><div class="bean-chat-scroll"></div></div>`;
  document.body.appendChild(root);
  const list = document.querySelector(".bean-chat-scroll")!;
  await act(async () => { render(h(FindBar, { seq: 1, initial: "AquaPure", onClose: () => {} }), root); });
  const input = root.querySelector<HTMLInputElement>(".bean-find-input")!;
  const count = () => root.querySelector(".bean-find-count")!.textContent;
  expect(input.value).toBe("AquaPure");
  expect(count()).toBe("No matches");
  await act(async () => {
    list.innerHTML = "<p>Get the aquapure filter.</p><p>AquaPure again</p>";
    await new Promise((r) => setTimeout(r, 50)); // the observer's frame
  });
  expect(count()).toMatch(/ of 2$/); // which one is current needs layout
});

test("a prefilled query over a chat already on screen matches at once", async () => {
  document.body.innerHTML = `<div class="bean-chat"><div class="bean-chat-scroll"><p>filter</p></div></div>`;
  document.body.appendChild(root);
  await act(async () => { render(h(FindBar, { seq: 1, initial: "filter", onClose: () => {} }), root); });
  expect(root.querySelector(".bean-find-count")!.textContent).toBe("1 of 1");
});
