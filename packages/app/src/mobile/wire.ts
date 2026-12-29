// What the page tells the native UI and what the native UI asks of it. ios/Bean/Wire.swift mirrors these
// types: change both. Everything here is plain JSON, and Swift draws it without knowing Bean's item kinds.

/** "bean", or the CLI that answers. */
export type Who = "bean" | "claude" | "codex" | "opencode" | "agy";

export interface Action {
  /** Handed back as `cardAction`'s / `rowAction`'s `action`. */
  id: string;
  label: string;
  style?: "primary" | "danger";
  /** Why it can't be tapped now. */
  blocked?: string;
}

export interface FieldOption { id: string; label: string; detail?: string }
export interface Field {
  id: string;
  label: string;
  /** `text` one line, `long` an editable body, `pick` one of `options`, `toggle` "true" / "". */
  kind: "text" | "long" | "pick" | "toggle";
  value: string;
  options?: FieldOption[];
}

/** Every confirm or progress card in one shape: a row in the chat, the rest in its sheet. */
export interface Card {
  /** An agent's glyph, or what the card is about. */
  icon: Who | "note" | "skill" | "todo" | "sprout" | "send" | "signal" | "plan";
  title: string;
  /** The row's second line: "Claude Code · my-app". */
  sub?: string;
  /** `asks` waits for the owner; `over` = dismissed or expired. */
  state: "asks" | "busy" | "done" | "failed" | "over";
  /** "Running", "Saved", "Expired"; absent while it asks. */
  stateText?: string;
  /** Read-only markdown under the title. */
  body?: string;
  fields?: Field[];
  /** Plan steps, or an agent's latest tool steps. */
  steps?: Array<{ text: string; state?: "done" | "now" | "failed" }>;
  /** Markdown: what it came back with. */
  result?: string;
  error?: string;
  images?: string[];
  /** The first is the row's button; the sheet shows all. */
  actions: Action[];
}

export interface Row {
  id: string;
  kind: "me" | "say" | "working" | "status" | "divider" | "card";
  /** Who speaks (say, working, card). */
  who?: Who;
  /** Markdown for `say`, plain text otherwise. */
  text?: string;
  /** ISO. */
  at?: string;
  quote?: { who: string; text: string };
  /** Data URLs. */
  images?: string[];
  /** An attached document's name. */
  file?: string;
  /** `me`: who it went to, when that isn't just Bean. */
  to?: Who[];
  /** A small label over the bubble: "Discord", a sprout's name, a speaker's name. */
  via?: string;
  /** `me`: "Queued", "Not read yet". */
  pending?: string;
  /** An agent's turn: its latest steps, how many in all, still going. */
  steps?: string[];
  stepCount?: number;
  streaming?: boolean;
  footer?: string;
  /** Reactions on it / that it offers, by core's names: "thumbs_up" "heart" "thumbs_down" "seedling" "check" "alarm". */
  reactions?: string[];
  reactable?: string[];
  tone?: "info" | "done" | "error";
  details?: string[];
  /** A status row's buttons: Undo, Try again… */
  actions?: Action[];
  card?: Card;
}

export interface OpenAgent { who: Who; busy: boolean; stopping: boolean; model?: string; project?: string }

/** The shown chat, all but its rows. */
export interface ChatView {
  mountId: string;
  /** What an unsent draft belongs to: a chat that moved between devices or reopened keeps this, not its
   * mount. Changes once under the same mount, when a new chat is first saved. */
  draftKey: string;
  home: boolean;
  /** The persona's name. */
  beanName: string;
  incognito: boolean;
  canIncognito: boolean;
  /** Who the composer talks to. */
  mode: Who;
  /** Enabled agents, Bean first. */
  agents: Array<{ who: Who; name: string; open: boolean }>;
  open: OpenAgent[];
  /** Bean or an agent is answering; `stop` names what Stop stops. */
  busy: boolean;
  stop?: { label: string };
  /** The model and effort the next message uses, and what else there is. */
  model: Field;
  effort?: Field;
  /** The agent's project ("" = scratch, "?" = none chosen yet); absent while Bean is addressed, unless a held send needs one. */
  project?: Field;
  /** `name` is what goes after the "/". */
  skills: Array<{ name: string; description: string }>;
  document?: { name: string; sent: boolean };
  /** Set = no composer; say this instead, with these buttons (`viewAction`). */
  readOnly?: { text: string; actions: Action[] };
  /** New Home posts wait above the composer (`homePosts`). */
  newPosts: boolean;
}

export interface ChatListRow {
  id: string;
  title: string;
  /** "9:12", "Mon", "Dec 3". */
  time: string;
  /** "Discord" / "Teams" for a synced one. */
  via?: string;
  starred: boolean;
  group?: string;
  active: boolean;
  unread: boolean;
  working: boolean;
  /** Its latest card waits for an answer. */
  awaiting: boolean;
  /** An open agent session. */
  live: boolean;
  /** False for a synced chat: it can't be starred, renamed, grouped or deleted. */
  editable: boolean;
}
export interface ChatList {
  sections: Array<{ key: string; label: string; rows: ChatListRow[] }>;
  groups: string[];
  homeActive: boolean;
  homeUnread: boolean;
  /** Why the list may be missing or stale. */
  problem?: string;
}

/** Posted to the native side beside link.ts's messages. */
export type ToScreen =
  /** `order` is every row id, `rows` only the ones that are new or changed. */
  | { type: "chat"; view: ChatView; order: string[]; rows: Row[] }
  | { type: "chats"; list: ChatList }
  /** Text handed back to that chat's composer, above any draft. `quote` = the row it replies to. */
  | { type: "refill"; mountId: string; text: string; images?: Array<{ data: string; mimeType: string }>; quote?: string }
  /** Something to tell the user once: a refused send, a failed action. */
  | { type: "notice"; text: string };

export type SendResult =
  | { kind: "sent" }
  /** The draft stays. `pickProject`: the agent needs a project first. */
  | { kind: "held"; hint?: string; pickProject?: boolean };

export type SaveNoteResult =
  | { kind: "saved"; slug: string; version: number }
  /** Nothing was written: the note was changed, archived or deleted elsewhere meanwhile. */
  | { kind: "stale"; why: string };

/** `window.beanAsk(name, args)`, each answering a promise. */
export interface Asks {
  /** Where the core may push to, and whether the app is off screen; `forget` = nowhere any more. */
  phone: (a: { token?: string; mac: string; away: boolean } | { forget: true }) => void;
  /** Another device uses the core (status "busy"): take it. */
  takeOver: () => void;
  /** Another device took it (status "revoked"): ask for it back. */
  takeBack: () => void;
  /** `quote` = the row it replies to. */
  send: (a: { text: string; images?: Array<{ data: string; mimeType: string }>; quote?: string }) => SendResult;
  /** A PDF or text file pinned to the chat; the error to show, or null. */
  attachDocument: (a: { name: string; data: string; mimeType: string }) => string | null;
  removeDocument: () => void;
  stop: () => void;
  stopAgent: (a: { who: Who }) => void;
  endAgent: (a: { who: Who }) => void;
  pickAgent: (a: { who: Who }) => void;
  /** `field` = model | effort | project. */
  pick: (a: { field: string; value: string }) => void;
  /** Off the record on or off (Home opens a separate chat). */
  toggleIncognito: () => void;
  react: (a: { row: string; reaction: string }) => void;
  /** Chinese ↔ English. */
  translate: (a: { text: string }) => string;
  rowAction: (a: { row: string; action: string }) => void;
  viewAction: (a: { action: string }) => void;
  homePosts: () => void;
  /** The sheet's fields once `values` are picked: a CLI's models depend on the CLI. */
  cardFields: (a: { row: string; values: Record<string, string> }) => Field[];
  cardAction: (a: { row: string; action: string; values: Record<string, string> }) => void;
  openHome: () => void;
  openChat: (a: { id: string }) => void;
  newChat: () => void;
  searchChats: (a: { query: string }) => Array<{ id: string; title: string; snippet: string }>;
  starChat: (a: { id: string; on: boolean }) => void;
  renameChat: (a: { id: string; title: string }) => void;
  /** null = out of its group. The error to show, or null. */
  groupChat: (a: { id: string; group: string | null }) => string | null;
  deleteChat: (a: { id: string }) => void;
  /** Sprout runs with something to read, newest first, plus the topics they fall in. */
  reports: () => { topics: string[]; reports: Report[] };
  listNotes: () => NoteRow[];
  noteImage: (a: { path: string }) => string | null;
  /** `slug` absent = a new note; with it, `version` is the one the text was based on. */
  saveNote: (a: { slug?: string; version?: number; title: string; body: string }) => SaveNoteResult;
  starNote: (a: { slug: string; on: boolean }) => void;
  archiveNote: (a: { slug: string }) => void;
}

export interface Report {
  id: string;
  sprout: string;
  /** The channel its reports go to, by its label; "" = none. */
  topic: string;
  /** ISO. */
  at: string;
  status: "ok" | "failed" | "attention";
  /** Markdown. */
  text: string;
  /** Its first words, without the markdown. */
  preview: string;
}
export interface NoteRow {
  slug: string;
  title: string;
  /** Its first line of text, without the markdown. */
  preview: string;
  /** Markdown. */
  body: string;
  version: number;
  /** ISO. */
  updated: string;
  project?: string;
  starred: boolean;
  open: number;
}
