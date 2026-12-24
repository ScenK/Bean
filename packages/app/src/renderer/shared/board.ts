import type { BoardPage } from "@bean/host";

export type BoardRows<S extends BoardPage["section"]> = Extract<BoardPage, { section: S }>["items"];

/** `section`'s rows, up to `pages` pages. `more` = there are others. */
export async function readBoard<S extends BoardPage["section"]>(section: S, pages = Infinity, limit = 100): Promise<{ items: BoardRows<S>; more: boolean }> {
  const items: unknown[] = [];
  let after: string | undefined;
  for (let n = 0; n < pages; n++) {
    const page = await window.bean.boardList({ section, limit, ...(after !== undefined ? { after } : {}) });
    items.push(...page.items);
    after = page.next;
    if (after === undefined) break;
  }
  return { items: items as BoardRows<S>, more: after !== undefined };
}
