import { useEffect, useRef, useState } from "preact/hooks";
import { Fragment, type ComponentChildren, type RefObject } from "preact";
import { ProposalCard } from "../../shared/ProposalCard.js";
import { CardRow } from "./CardBubble.js";
import { Markdown } from "../../shared/Markdown.js";
import { ImageRow } from "./ImageRow.js";
import { NoteCard } from "./NoteCard.js";
import { SkillCard } from "./SkillCard.js";
import { TodoCard } from "./TodoCard.js";
import { SproutRunCard } from "./SproutRunCard.js";
import { SendCard } from "./SendCard.js";
import { CoordinationProposalCard } from "./CoordinationProposalCard.js";
import { RoutineDraftCard } from "./RoutineDraftCard.js";
import { LiveOfferCard } from "./LiveOfferCard.js";
import { DelegateCard } from "./DelegateCard.js";
import { PlanRail } from "./PlanCard.js";
import { TerminalPane, type TabShortcut } from "./TerminalPane.js";
import { AgentAvatar, AGENT_NAMES, agentLabel } from "../../shared/AgentAvatar.js";
import { AgentPill, PLAN_PROJECT_LOCKED, PROJECT_LOCKED } from "./AgentPill.js";
import { OFF_RECORD_TODO } from "@bean/core/sprout-trigger";
import { effortLabel } from "@bean/core/models";
import { isTextDocument, readTextDocument } from "@bean/core/text-document";
import { MAX_IMAGES_PER_MESSAGE, PDF_MIME, DOC_NO_PATH, baseName, docFileGuard, formatSize, hasFolder, isDocument, hasPending, userTargets, imageFileGuard, insertDroppedPath, readImageFile, itemAgent, type PinnedPdf, startsAgentRun, type AgentId, type ChatItem, type ChatQuote, type ReactionName } from "../../shared/chat-types.js";
import { quoteOf, seedQuote, selectedIn } from "./quote.js";
import {
  HANDOFF_ITEMS, LIVE_AGENTS, alsoWorking, canContinueLive, projectPickerOptions, type PickerOption, type ProjectState, type ProjectsStatus, type SendVerdict, chatHeader, handoffItems, imageLabel, isLiveAgent, labelPreviews, mappedImageLabels, offerAgent, removeImageLabel, sproutOutcome, type AgentState, type ImageLabels,
} from "./agent-mode.js";
import { dividerLabel, isOutcomeTurn, timeDividers, TRIM_NOTICE, trimNoticeText } from "./chat-thread.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { mentionInsert, mentionMenu, mentionTokenAnywhere, routeOf, type MentionEntry } from "./mentions.js";
import { retryWarning } from "./fan-out.js";
import { SECTION_TITLES, isLocalPath, legacyAgentSlash, resolveSlash, skillPrefill, slashInsert, slashMenu, slashPick, slashToken, type SlashEntry } from "./slash-commands.js";
import { useCmdLinks } from "./chat-links.js";
import { FilePreview } from "./FilePreview.js";
import { pushInputHistory, readInputHistory, recallStep, type Recall } from "./input-history.js";
import { copyPath, useCapabilities } from "../../shared/capabilities.js";
import type { BoundDelivery, RoomCard, RoomMeta } from "@bean/host";
import type { UnsentActions } from "./bean-sends.js";
import type { Refill } from "./chat-session-util.js";
import { RoomNotices, UnknownRow } from "./RoomNotices.js";
import { unsupportedCopy } from "../../shared/remote-refusal.js";
import { PanelEmptyState } from "../../shared/PanelEmptyState.js";
import { coreNameOf, coreOffline, useCoreStatus } from "../../shared/core-status.js";
import type { AvailableModel, CardEdit, CliName, ImageAttachment, LiveCli, LinkedNote, MindItem, Project, RouteSuggestion, Skill } from "@bean/core";
import type { ChatDrop, DroppedImage } from "../../../channels.js";
import { MOD_LABEL } from "../../shared/mod-key.js";
import { SeedsPopover } from "./SeedsPopover.js";
import { RemindersPopover } from "./RemindersPopover.js";
import { refreshReminders, useReminders } from "./reminders.js";
import { ReactionBar } from "./ReactionBar.js";
import { TranslateButton, TranslationBubble } from "./TranslationBubble.js";
import { translatableText, useTranslations } from "./translate.js";
import { CopyButton } from "../../shared/CopyButton.js";
import { offeredReactions } from "./reactions.js";
import { activeSeeds, refreshSeeds, useSeeds } from "./seeds.js";

/** Esc Esc: the window for the second press. */
const ESC_STOP_MS = 800;
/** How long the several-agents-working Esc hint stays (#1514). */
const MULTI_BUSY_HINT_MS = 4000;

/** The running turn Stop / Esc Esc ends — an agent's (`agent`, named in the hint) or Bean's own
 * (working row). `key` changes with every turn, so an Esc armed for one never stops the next. */
/** Copy while a Discord bot still runs an adopted thread's session (#1588, #1589: the desk steers it there). */
export const botHeldText = (cli: LiveCli): string => `${AGENT_NAMES[cli]} · running in Discord bot`;
export const botHeldTip = (coreName: string): string => `Tool steps show in Discord until this session ends; then Continue live moves it to ${coreName}.`;
/** #1589: the bot stopped running it (it exited, or the session ended there) — Continue live reopens it here. */
export const botEndedText = (cli: LiveCli): string => `${AGENT_NAMES[cli]} · ended · Continue live`;
export interface StopTarget { key: string; kind: "live" | "bean"; agent?: LiveCli; stopping: boolean }

/** One open agent session, for the banner (one) or the roster strip (two or more, #1453). */
export interface RosterAgent { agent: LiveCli; projectPath?: string; model?: string; effort?: string; busy: boolean; stopping?: boolean;
  /** A linked chat's session (#1583): it runs on the host. `steers` = it is (or isn't) the one Discord steers; absent = not known. */
  onMac?: true; steers?: boolean }

/** An image to attach, wherever it came from; `path` = its file on disk, "" when it has none. */
interface ImageSource { type: string; size: number; path: string; read: () => Promise<{ attachment: ImageAttachment; dataUrl: string }> }
/** A document (PDF or text file) to pin, wherever it came from; `read` resolves to its base64 payload. */
interface PdfSource { size: number; filename: string; path: string; read: () => Promise<string> }
const droppedName = (d: DroppedImage): string => d.name ?? baseName(d.path);

/**
 * Full-size preview for a chat image. Native `<dialog>`, so the backdrop, Esc-to-close and
 * focus trapping come from the platform — click the image to toggle fit ↔ 1:1 zoom.
 */
function ImagePreview({ image, onClose }: { image: { dataUrl: string; path?: string }; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const reveal = useCapabilities().has("pathOpen");
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog
      ref={ref}
      class="bean-image-preview"
      aria-label="Image preview"
      onClose={onClose}
      // A click landing on the dialog itself (not its content) is a backdrop click.
      onClick={(e) => { if (e.target === ref.current) ref.current?.close(); }}
    >
      {/* Button, not a bare img: the zoom toggle has to be reachable by keyboard too. */}
      <button
        type="button"
        class={`bean-image-preview-img${zoomed ? " bean-image-preview-img--zoom" : ""}`}
        title={zoomed ? "Fit to window" : "Zoom to full size"}
        // Explicit label: without it the accessible name falls through to the child img's alt,
        // which says nothing about this being the zoom toggle.
        aria-label="Toggle full-size zoom"
        aria-pressed={zoomed}
        onClick={() => setZoomed((z) => !z)}
      >
        <img src={image.dataUrl} alt="image preview" />
      </button>
      <div class="bean-image-preview-actions">
        {image.path ? (
          // A remote core's file is on its machine (#812): copy the path instead of revealing it.
          <button type="button" class="bean-btn" onClick={() => void (reveal ? window.bean.revealInFinder(image.path!) : copyPath(image.path!))}>
            {reveal ? "Show in Finder" : "Copy path"}
          </button>
        ) : null}
        <button type="button" class="bean-btn bean-btn--ghost" onClick={() => ref.current?.close()}>Close</button>
      </div>
    </dialog>
  );
}

const NO_KEYS: ReadonlySet<string> = new Set();

/** The linked chip's degraded state (#1581), after the thread's name. */
export function deliveryLabel(d: BoundDelivery): string {
  if (d.state === "offline") return d.waiting ? `Discord offline · ${d.waiting} waiting to post` : "Discord offline";
  if (d.state === "unreachable") return "thread unreachable";
  if (d.state === "owner-changed") return "owner changed";
  return "";
}

// Built once: every bubble formats its time on every render.
const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const clock = (at: string): string => CLOCK.format(new Date(at));

/** How many pictures a core-owned chat's row has: their bytes stay with the window that sent them. */
const imageCount = (it: ChatItem): number => (it as { imageCount?: number }).imageCount ?? 0;

export function ChatPanel({
  hidden,
  homePosts = false,
  mountId,
  room,
  newestAtBefore,
  onRetrySave,
  nearBottomRef,
  draftImagesRef,
  inputRef,
  stagedRef,
  quoteRef,
  terminalOpen,
  onToggleTerminal,
  onTerminalOpen,
  onShells,
  onShellStarting,
  terminalShortcut,
  items,
  unsent,
  onUnsent,
  coreNotice,
  busy,
  canQueue = false,
  model,
  status,
  prefillUrl,
  refill,
  linkedNote,
  clis,
  projects,
  runModels,
  lastUsedModels,
  lastUsedEfforts,
  skills,
  delegateCli,
  onSlashOpen,
  onSend,
  pdf,
  onAttachPdf,
  onRemovePdf,
  imageLabels,
  onStageImage,
  onConfirm,
  onCancel,
  onCardConfirm,
  onCardEdit,
  onCardDismiss,
  onReact,
  reactBusy = NO_KEYS,
  reactFailed = NO_KEYS,
  onTodoDismiss,
  onSproutDismiss,
  onOfferDismiss,
  onDelegateConfirm,
  autoFocusDelegateId,
  onDelegateDismiss,
  confirming,
  onDelegateCancelTask,
  grantCardId,
  runAgainCardId,
  onDelegateRunAgain,
  retryRowId,
  onRetryTurn,
  onRetryDelivery,
  onContinueLive,
  onSaveToNotes,
  onUnlink,
  incognito,
  notSaved = false,
  onToggleIncognito,
  onWorkDone,
  home,
  continueButton,
  continued,
  planBar,
  endedAgents,
  rail,
  renderPlan,
  onOpenContinued,
  linked,
  onOpenLinked,
  onUnlinkThread,
  onReconnect,
  onReopen, onCardInput,
  botHeld,
  botEnded,
  onBotContinue,
  onBotStop,
  terminalProject,
  onLinkAction,
  onOpenAsTask,
  initialQuote,
  onOpenTask,
  onMemoryUndo,
  onForgetUndo,
  mode,
  agentProject,
  agentModel,
  agentEffort,
  live,
  openAgents = [],
  roster = [],
  onSteerFromDiscord,
  agentStates,
  offerLaunch,
  onPickAgent,
  onPickProject,
  projectPinned,
  projectState,
  projectsStatus,
  onRetryProjects,
  onUseScratch,
  onPickModel,
  onPickEffort,
  beanEfforts,
  onEndAgent,
  onEndAll,
  stopTarget,
  onStopTurn,
  onStopAgent,
  relay,
  onToggleRelay,
}: {
  /** A chat kept mounted in the background while another one is shown. */
  hidden?: boolean;
  /** Home with posts nobody has seen (#961): the jump-down pill shows even at the bottom, until they are. */
  homePosts?: boolean;
  /** This chat's mount: its terminal pane's shell is keyed by it. */
  mountId: string;
  /** The composer, owned by ChatSession: an unsent draft keeps the chat mounted on a switch. */
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Written each render: images staged or still reading, which an unsent draft includes (#1197). */
  stagedRef?: { current: number };
  /** Written each render: the staged quote, which an unsent draft includes (#1327). */
  quoteRef?: { current: ChatQuote | undefined };
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  onTerminalOpen: (open: boolean) => void;
  onShells: (count: number) => void;
  /** A terminal tab's shell started (+1) or finished starting (-1). */
  onShellStarting?: (delta: number) => void;
  terminalShortcut: { current: ((s: TabShortcut) => void) | null };
  items: ChatItem[];
  /** Lines under a message for Bean that wasn't sent (#1923), by row id. */
  unsent?: ReadonlyMap<string, UnsentActions>;
  onUnsent?: (rowId: string, what: "resend" | "edit" | "remove") => void;
  /** Why Bean can't be asked at all from here: the draft stays. */
  coreNotice?: string;
  busy: boolean;
  /** While `busy`, a Bean-bound send queues (#1435) instead of staying in the composer. */
  canQueue?: boolean;
  model: string;
  status: "idle" | "working" | "done" | "error";
  // A path/URL just dropped on the avatar's box (no skill chosen) — inserted as literal,
  // editable text so the user can see it and add instructions before sending, rather than
  // silently riding along as hidden context on whatever they type next. Image files attach the
  // way a drop on the composer does.
  prefillUrl?: ChatDrop;
  // Text the chat hands back to the composer (a Continue live the host rejected), above any draft;
  // Edit & resend (#1422) also hands back the failed turn's images and quote.
  refill?: Refill;
  // The note this chat continues from (header chip; ✕ unlinks so saves become new notes).
  linkedNote?: LinkedNote;
  // Run-choice data for DelegateCard's project/model/CLI pickers.
  clis: CliName[];
  projects: Project[];
  runModels: AvailableModel[];
  lastUsedModels: Record<string, string>;
  lastUsedEfforts?: Record<string, string>;
  // Full current skill list — SkillCard uses it to live-recompute "replaces existing"
  // against the user's edited name, not just the model's originally-proposed one.
  skills: Skill[];
  /** Settings' delegate CLI preference — a terminal skill's `/` caption names the CLI main picks. */
  delegateCli: string;
  onSlashOpen: () => void;
  /** Clears the draft, images and quote only on `sent`; `held` keeps them (`gate` opens the project picker). */
  /** A promise = the send prepares first (a multi-`@` staging its images, #1513): the composer clears only once it is `sent`. */
  onSend: (text: string, images?: ImageAttachment[], quote?: ChatQuote) => SendVerdict | Promise<SendVerdict>;
  /** The chat's pinned document (Bean mode only): `sent` once a turn carried it. */
  pdf?: { filename: string; size: number; path: string; sent: boolean };
  onAttachPdf: (pdf: PinnedPdf) => void;
  onRemovePdf: () => void;
  /** Agent mode's `[Image #N]` → staged image map (chat-scoped, read-only here). */
  imageLabels: ImageLabels;
  /** Gives the core an image for `agent`; its `[Image #N]`. `composer` = the text it lands in (numbering). Throws why not, for the user. */
  onStageImage: (img: ImageAttachment, composer: string, agent: LiveCli) => Promise<string>;
  onConfirm: (id: string, editedPrompt: string, run: RouteSuggestion) => void;
  onCancel: (id: string) => void;
  /** A card's tap, which the core runs (#1924). */
  onCardConfirm: (id: string, options?: Partial<Pick<RoomCard, "do" | "edits" | "asNew" | "includeImages">>) => void;
  /** What was typed so far into a waiting card. */
  onCardEdit: (id: string, edits: CardEdit) => void;
  onCardDismiss: (id: string) => void;
  /** A reaction on a Bean reply or Home post (#1287); absent = no bars. `reactBusy`/`reactFailed`:
   * `<item id>:<emoji>` keys of actions in flight / that didn't take. */
  onReact?: (id: string, r: ReactionName) => void;
  reactBusy?: ReadonlySet<string>;
  reactFailed?: ReadonlySet<string>;
  onTodoDismiss: (id: string) => void;
  onSproutDismiss: (id: string) => void;
  onOfferDismiss: (id: string) => void;
  onDelegateConfirm: (id: string, editedPrompt: string, choice: { projectPath: string; model?: string; effort?: string; cli?: CliName }) => void;
  /** The delegate card a `/` send just created — the only card that takes focus. */
  autoFocusDelegateId?: string;
  onDelegateDismiss: (id: string) => void;
  /** Cards whose confirm the core hasn't answered yet. */
  confirming?: ReadonlySet<string>;
  onDelegateCancelTask: (id: string) => void;
  /** The delegate card whose task grant is live: it says follow-ups continue its session. */
  grantCardId?: string;
  /** The settled delegate card offering Run again / Start again (#1376). */
  runAgainCardId?: string;
  onDelegateRunAgain: (id: string) => void;
  /** The failed turn's error row offering Try again / Edit & resend (#1422), if any. */
  retryRowId?: string;
  onRetryTurn: (id: string) => void;
  /** A fan-out leg's Retry (#1512): resend that row to that agent (status row id). */
  onRetryDelivery: (id: string) => void;
  onContinueLive: (id: string) => void;
  onSaveToNotes: () => void;
  /** Absent: the core can't drop a chat's note link (an older remote core), so no ✕. */
  onUnlink?: () => void;
  // Off the record: nothing from this chat is remembered at close.
  incognito: boolean;
  /** Was off the record once: never saved. */
  notSaved?: boolean;
  /** A core-owned chat (#1890): what its room says of it. */
  room?: RoomMeta;
  /** The newest time among rows above `items` that aren't loaded: the first divider needs it. */
  newestAtBefore?: string;
  onRetrySave?: () => void;
  /** Kept true while the transcript's end is in view. */
  nearBottomRef?: { current: boolean };
  /** The composer's staged images, for a draft that has to move to another chat. */
  draftImagesRef?: { current: ImageAttachment[] };
  onToggleIncognito: () => void;
  /** Closes the chat's work (#1792); absent = none is open, or an agent is on it. */
  onWorkDone?: () => void;
  /** Home (#960): its empty state, and Off the record opens a separate chat. */
  home?: boolean;
  /** Continue in Discord's header button (ContinueDiscord), when this chat may offer it. */
  continueButton?: ComponentChildren;
  /** The running plan's bar above the composer (#1456, PlanBar). */
  planBar?: ComponentChildren;
  /** Agents the waiting plan reopens when it goes on: their sessions ended meanwhile. */
  endedAgents?: readonly LiveCli[];
  /** The plan the status rail follows (ChatSession's railPlan). */
  rail?: Extract<ChatItem, { kind: "plan" }>;
  /** A propose_plan card (#1456, PlanCard) — ChatSession owns its actions. */
  renderPlan: (it: Extract<ChatItem, { kind: "plan" }>) => ComponentChildren;
  /** The thread this chat moved to: read-only, Open thread instead of a composer. */
  continued?: { title: string };
  onOpenContinued?: () => void;
  /** The Discord thread this chat is linked to (#1579): the header's "⇄ #title" chip in place of Continue,
   * and Off the record is off limits. */
  linked?: { title: string; conversationId: string; delivery?: BoundDelivery };
  onOpenLinked?: (conversationId: string) => void;
  /** Reconnect here (#1581) on an older plain Continue's pointer row; absent = Open thread only. */
  onReconnect?: () => void;
  /** The core let this chat go while the shell was away (#1582): reopen its thread in a fresh chat. */
  onReopen?: () => void;
  /** Something was typed or picked in a card. */
  onCardInput?: (id: string) => void;
  /** #1588: the Discord bot still runs this adopted thread's session — the desk steers it there (#1589). */
  botHeld?: LiveCli;
  /** #1589: the bot held it and stopped (exited, or the session ended there) — not reopened here yet. */
  botEnded?: LiveCli;
  /** #1589: Continue live here / Continue live — the session moves to the core. */
  onBotContinue?: () => void;
  /** #1589: Stop on a bot-held session — `stop` in its thread. */
  onBotStop?: () => void;
  /** #1588: a linked thread's session project — the terminal's cwd in Bean mode. */
  terminalProject?: string;
  /** The chip menu's Unlink (#1580), after its confirm. */
  onUnlinkThread?: () => void;
  /** A link row's Retry link / Check again (#1579). */
  onLinkAction?: (id: string) => void;
  /** Home's Open as task (#1329): the staged quote spins off into a new task chat; false = refused (kept here). */
  onOpenAsTask?: (quote: ChatQuote) => boolean;
  /** A spun-off task chat starts with the quote staged (not sent). */
  initialQuote?: ChatQuote;
  /** A Home `task-link` row's Open: show that task chat. */
  onOpenTask?: (threadId: string) => void;
  onMemoryUndo: (id: string) => void;
  onForgetUndo: (id: string) => void;
  // Agent mode: who answers typed text, the project an agent would start in ("" = scratch), and
  // the window's running session (busy = a turn is in flight; the composer stays usable).
  mode: AgentId;
  agentProject: string;
  /** The model the next fresh start uses ("" = CLI has no models in clis.json) — already checked against clis.json. */
  agentModel: string;
  /** The effort the next fresh start uses (undefined when the model declares none). */
  agentEffort?: string;
  /** `model`/`effort` = what the running session launched with. */
  live?: { agent: LiveCli; projectPath?: string; model?: string; effort?: string; busy: boolean; stopping?: boolean };
  /** Every CLI with an open session in this chat (#1452) — Continue live is offered only for the others. */
  openAgents?: readonly LiveCli[];
  /** The chat's open sessions: one = the banner, two or more = the roster strip. */
  roster?: readonly RosterAgent[];
  /** The `@` menu's badge per enabled agent. */
  agentStates?: Partial<Record<LiveCli, AgentState>>;
  /** What a hand-off offer's Start launches (what its tap says). */
  offerLaunch: (offerPath: string) => { projectPath: string; model?: string; effort?: string };
  onPickAgent: (agent: AgentId) => void;
  /** false = refused (an open session pins the project). */
  onPickProject: (path: string) => boolean;
  /** The core holds the chat to its project (`RoomMeta.project`): a session or a plan runs there. */
  projectPinned?: boolean;
  /** The chat's live destination and its catalog's load (#1511): the strip and the inline picker. */
  projectState: ProjectState;
  projectsStatus: ProjectsStatus;
  onRetryProjects: () => void;
  /** The error picker's Use Scratch: launches go to scratch though the catalog didn't load. */
  onUseScratch: () => boolean;
  onPickModel: (model: string) => void;
  /** Bean mode: `undefined` = the model's default. */
  onPickEffort: (effort: string | undefined) => void;
  /** Efforts Bean's own model offers (the pill's Bean-mode effort segment). */
  beanEfforts?: readonly string[];
  onEndAgent: (agent: LiveCli) => void;
  onEndAll: () => void;
  stopTarget?: StopTarget;
  /** Stop `stopTarget`; a live session stays (working-row Stop, composer Esc Esc). */
  onStopTurn: () => void;
  /** Steer from Discord (#1583): make this linked chat's `agent` session the one Discord steers. */
  onSteerFromDiscord?: (agent: LiveCli) => void;
  /** Stop one agent's running turn (banner / roster chip); its session stays. */
  onStopAgent: (agent: LiveCli) => void;
  /** "Let them talk" as the core runs it, and the roster's switch for it: there once two agents the user messaged are open. */
  relay?: RoomMeta["relay"];
  onToggleRelay?: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const caps = useCapabilities();
  // A time divider (#977) above each item the chat resumed at after a quiet spell — restored chats too.
  const dividers = timeDividers(items, newestAtBefore);
  const divider = (id: string): ComponentChildren => {
    const at = dividers.get(id);
    return at ? <div key={`gap-${id}`} class="bean-chat-divider">{dividerLabel(at)}</div> : null;
  };
  // Each row and its divider in one fragment keyed by the item, so a trim of older rows never remounts
  // (and resets) the rows kept. An item that renders nothing (a batch's later post — drawn inside its
  // fold) gets no divider here.
  const withDividers = (nodes: ComponentChildren[]): ComponentChildren[] =>
    nodes.map((node, i) => (node == null ? node : <Fragment key={items[i]!.id}>{divider(items[i]!.id)}{node}</Fragment>));
  // A remote core (#812): no terminal pane, and this machine's file paths mean nothing there.
  const pty = caps.has("pty");
  const localPaths = caps.has("pathOpen");
  // A confirm card's action runs only once the core is known to run its op (#1540): off and saying why
  // otherwise — not on this core, or its handshake still loading.
  const opBlocked = (op: string): string | undefined => {
    const s = caps.support(op);
    return s === "yes" ? undefined : s === "no" ? unsupportedCopy(caps) : "Waiting for the core…";
  };
  // Past a hold (#1673) is one of the ways a card is confirmed.
  const canForce = caps.support("roomCard") === "yes";
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [linkMenu, setLinkMenu] = useState(false);
  useCmdLinks(scrollRef, mountId, { paths: localPaths, urls: pty, onPreview: setFilePreview });
  const [pendingImages, setPendingImages] = useState<Array<{ attachment: ImageAttachment; dataUrl: string }>>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  // A command typed while Bean answers isn't queued (#1435): this says why the draft stayed, for as
  // long as that turn runs (keyed by it, so it's derived away — no effect to reset it).
  const [busyHintFor, setBusyHintFor] = useState<string | undefined>(undefined);
  // The message the next send replies to (the strip above the composer); cleared by a send or ✕.
  const [quote, setQuote] = useState<ChatQuote | undefined>(initialQuote);
  useEffect(() => { if (initialQuote) inputRef.current?.focus(); }, []);
  if (quoteRef) quoteRef.current = quote;
  // FileReader is async — a submit racing an unfinished read would send the text without its
  // image (and orphan the image onto the next turn). Submit blocks while any read is in flight.
  const [readsInFlight, setImageReadsInFlight] = useState(0);
  /** An avatar drop waiting for the core's handshake (see the prefill effects). */
  const [heldDrop, setHeldDrop] = useState<ChatDrop | undefined>(undefined);
  const imageReadsInFlight = readsInFlight + (heldDrop ? 1 : 0);
  // A send still preparing (#1513): another can't start, and its draft stays until it is sent.
  const [preparing, setPreparing] = useState(false);
  const locked = room?.unreadable === true || room?.readOnly === true;
  if (stagedRef) stagedRef.current = pendingImages.length + imageReadsInFlight;
  if (draftImagesRef) draftImagesRef.current = pendingImages.map((i) => i.attachment);
  // Clicked transcript image, shown full-size in the overlay. Generated images carry a `path`
  // (so they also offer "Show in Finder"); pasted/dropped ones only exist as a data URL.
  const [preview, setPreview] = useState<{ dataUrl: string; path?: string } | null>(null);

  // Slots reserved by accepted-but-still-reading files. A ref, not state: a second paste
  // arriving before the first batch's FileReaders resolve must see those reservations
  // synchronously, or the two batches together can exceed the per-message cap.
  const reservedSlotsRef = useRef(0);
  // Agent mode (#951): the composer's `[Image #N]` labels that have a preview — the chip strip
  // follows the text, re-read on every composer change (resizeInput runs on each one).
  const [labelChips, setLabelChips] = useState<Array<{ n: number; preview: string }>>([]);
  // Seeds (#1159): Home only, hidden completely when the dial is off (or the core can't list them).
  const seeds = useSeeds();
  const showSeeds = !!home && seeds.enabled;
  const [seedsOpen, setSeedsOpen] = useState(false);
  useEffect(() => { if (home && !hidden) refreshSeeds(); }, [home, hidden]);
  useEffect(() => { if (!showSeeds || hidden) setSeedsOpen(false); }, [showSeeds, hidden]);
  // Reminders (#1364): Home only, shown while something is pending or the popover is open (it closes itself
  // when empty, unless it has an error to show) — dial and Brain don't matter.
  const reminders = useReminders();
  const [remindersOpen, setRemindersOpen] = useState(false);
  const showReminders = !!home && (reminders.length > 0 || remindersOpen);
  useEffect(() => { if (home && !hidden) refreshReminders(); }, [home, hidden]);
  useEffect(() => { if (!home || hidden) setRemindersOpen(false); }, [home, hidden]);

  const beanName = usePersonaName();
  const agentMode = mode !== "bean";
  const attachable = agentMode ? "Images" : caps.textDocuments === "yes" ? "Images, PDFs and .txt, .md or .csv files" : "Images and PDFs";
  const localPathHint = `That's a file on this machine — ${caps.host ?? "the core"} can't open it. ${attachable} still attach.`;
  const liveAgents = clis.filter(isLiveAgent);
  const agentName = agentLabel(mode, beanName);
  const projectName = (path: string): string => projects.find((p) => p.path === path)?.name ?? "scratch";
  // The open agents' banner: a path not (yet) in the list is shown as itself, not as scratch (#1456).
  const placeName = (path: string): string => projects.find((p) => p.path === path)?.name ?? (path || "scratch");
  const modelName = (id: string): string => runModels.find((m) => m.id === id)?.label ?? id;
  // The chip names the running session's actual model/effort, else the next start's.
  const rosterProject = roster.find((r) => r.projectPath !== undefined)?.projectPath;
  const projectLocked = roster.length > 0 ? PROJECT_LOCKED : projectPinned ? PLAN_PROJECT_LOCKED : undefined;
  const chipModel = live ? live.model : agentModel || undefined;
  const chipEffort = live ? live.effort : agentEffort;
  // The `/` and `@` menus: the `/word` or `@word` before the caret ("" = closed), whether it sits
  // mid-text (a pick completes the name in place), and the picked row.
  const [slashText, setSlashText] = useState("");
  const [slashMid, setSlashMid] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  // A habitual `/claude` (#1453): the hint shows while it's typed, and the draft stays.
  const [legacyHint, setLegacyHint] = useState<AgentId | undefined>(undefined);
  // The `/` menu hides while Bean answers; the `@` menu doesn't — a message to agents goes at once (#1512).
  const mentioning = /^[@＠]/.test(slashText);
  const menu = slashText && !busy && !mentioning
    ? slashMenu(slashText, mode, { skills, delegate: { projects, clis, models: runModels, delegateCli, lastUsedModels } })
    : undefined;
  const agentMenu = mentioning ? mentionMenu(slashText, liveAgents, agentStates) : undefined;
  const pickable: Array<SlashEntry | MentionEntry> = menu ?? agentMenu ?? [];
  const activeEntry = pickable.length ? pickable[((slashIndex % pickable.length) + pickable.length) % pickable.length] : undefined;
  // Esc Esc stops the running turn: the first press arms (and still reaches an overlay's Escape),
  // a second within ESC_STOP_MS stops. Anything else in between disarms. The arm holds the target's
  // key, so it is derived away (not reset by an effect, which could run after the next press) the
  // moment another turn takes over — a same-tick hand-off is never stopped by a leftover arm.
  const [escArmedKey, setEscArmedKey] = useState<string | undefined>(undefined);
  const escTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const disarmEsc = (): void => { clearTimeout(escTimer.current); setEscArmedKey(undefined); };
  const canStop = stopTarget !== undefined && !stopTarget.stopping;
  const escArmed = canStop && escArmedKey === stopTarget.key;
  const escHint = (kind: StopTarget["kind"]) =>
    escArmed && stopTarget?.kind === kind ? <span class="bean-agent-banner-hint">Esc again to stop</span> : null;
  // The agent Esc Esc would stop is named — it may not be the one you're addressing.
  const agentEscHint = (agent: LiveCli) =>
    escArmed && stopTarget?.agent === agent ? <span class="bean-agent-banner-hint">Esc again to stop {AGENT_NAMES[agent]}</span> : null;
  // Esc with several agents working and none of them Esc Esc's to stop (stopWho = none, #1514): say
  // where Stop is instead of doing nothing. Shown briefly; gone once fewer than two are working.
  const [escMultiAt, setEscMultiAt] = useState(false);
  const escMultiTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const multiBusy = !stopTarget && roster.filter((r) => r.busy).length >= 2;
  // A linked chat's session (#1583): where it runs; one Discord doesn't steer says so and offers to take over.
  const linkedHint = (r: RosterAgent) => (r.onMac ? (
    <>
      <span class="bean-agent-banner-hint">on {coreName}</span>
      {r.steers === false && linked ? <span class="bean-agent-banner-hint">Not in #{linked.title}</span> : null}
      {r.steers === false && onSteerFromDiscord ? (
        <button type="button" class="bean-status-action" title="Discord's messages go to this session"
          onClick={() => onSteerFromDiscord(r.agent)}>Steer from Discord</button>
      ) : null}
    </>
  ) : null);
  const multiBusyHint = escMultiAt && multiBusy;
  const showMultiBusyHint = (): void => {
    setEscMultiAt(true);
    clearTimeout(escMultiTimer.current);
    escMultiTimer.current = setTimeout(() => setEscMultiAt(false), MULTI_BUSY_HINT_MS);
  };
  useEffect(() => () => clearTimeout(escMultiTimer.current), []);
  const menuToken = (el: HTMLTextAreaElement): string => slashToken(el.value, el.selectionStart) || mentionTokenAnywhere(el.value, el.selectionStart);
  useEffect(() => () => clearTimeout(escTimer.current), []);
  // The draft as typed, for the destination strip: who it reaches if sent now — routeOf, the send's own routing.
  const [draft, setDraft] = useState("");
  const route = routeOf(draft, mode);
  // Only enabled agents: a draft naming Bean beside them or a disabled one is refused at send (held),
  // so the strip never names it.
  const routeAgents = route.to.every((a) => isLiveAgent(a) && clis.includes(a)) ? route.to.filter(isLiveAgent) : [];
  const routeAgent = routeAgents[0];
  // Reaches only live agents with a message (and no /skill): it goes even while Bean answers (#1512) —
  // so does one to Bean beside agents, whose Bean leg waits its turn on the shared row (#1513).
  const liveOnly = (r: ReturnType<typeof routeOf>): boolean =>
    !r.bare && (r.to.every(isLiveAgent) || (r.to.length > 1 && r.to.some(isLiveAgent))) && !resolveSlash(r.ask, r.to[0]!, { skills });
  const pickerId = `bean-projects-${mountId}`;
  const onComposerInput = (el: HTMLTextAreaElement): void => {
    setDraft(el.value);
    const next = menuToken(el);
    if (next.startsWith("/") && !slashText) onSlashOpen();
    setLegacyHint(legacyAgentSlash(el.value, mode, { skills }));
    if (next !== slashText) setSlashIndex(0);
    setSlashText(next);
    setSlashMid(!!next && el.selectionStart > next.length);
  };
  // Agent mode (#628): an image is an `[Image #N]` label in the composer, for a file the core gives the agent
  // by path. Inserted at the cursor as it is when the label is ready.
  const insertImageLabel = (label: string): void => {
    const el = inputRef.current;
    if (!el) return;
    const next = insertDroppedPath(el.value, label, el.selectionStart, el.selectionEnd);
    el.value = next.value;
    el.focus();
    el.setSelectionRange(next.cursor, next.cursor);
    resizeInput();
  };
  // The agent-mode cap counts the labels still in the composer, plus stages in flight.
  const labelsInComposer = (): number => mappedImageLabels(inputRef.current?.value ?? "", imageLabels).length + reservedSlotsRef.current;
  const stageIntoLabel = (img: ImageAttachment, agent: LiveCli): void => {
    reservedSlotsRef.current += 1;
    setImageReadsInFlight((n) => n + 1);
    void onStageImage(img, inputRef.current?.value ?? "", agent)
      .then(insertImageLabel)
      .catch((err: Error) => setImageError(err.message))
      .finally(() => {
        reservedSlotsRef.current -= 1;
        setImageReadsInFlight((n) => n - 1);
      });
  };

  // Bean's pending chips carried into an agent (a mode switch) become labels.
  useEffect(() => {
    if (!isLiveAgent(mode) || pendingImages.length === 0) return;
    const carried = pendingImages;
    setPendingImages([]);
    setImageError(null);
    for (const img of carried) {
      if (labelsInComposer() >= MAX_IMAGES_PER_MESSAGE) { setImageError(`At most ${MAX_IMAGES_PER_MESSAGE} images per message.`); break; }
      stageIntoLabel(img.attachment, mode);
    }
  }, [mode, pendingImages.length]);

  // A composer drop/paste and an avatar drop (DroppedImage) take the same path, so both attach alike.
  const attachImageFiles = (files: File[]): void =>
    attachImages(files.map((file) => ({ type: file.type, size: file.size, path: window.bean.getPathForFile(file), read: () => readImageFile(file) })));
  const attachDropped = (dropped: DroppedImage[]): void => {
    const isDoc = (d: DroppedImage): boolean => isDocument(d.mimeType, droppedName(d));
    const pdfs = dropped.filter(isDoc);
    const images = dropped.filter((d) => !isDoc(d));
    if (images.length > 0) attachDroppedImages(images);
    else setImageError(null);
    // No file on disk (a sprout report): an agent couldn't open it, so the chat goes back to Bean.
    const pathless = pdfs.some((d) => d.name !== undefined);
    if (pathless) { onPickAgent("bean"); inputRef.current?.focus(); }
    else if (agentMode) { insertPdfPaths(pdfs.map((d) => d.path)); return; }
    attachPdfs(pdfs.map((d) => ({
      size: d.size, filename: droppedName(d), path: d.path,
      read: () => (d.data === undefined ? Promise.reject(new Error("not read")) : Promise.resolve(d.data)),
    })));
  };
  // Agent mode: an agent reads a PDF by path, so each goes in as text, like any other dropped file —
  // never staged, never sent to Bean. One with no path (a paste, a browser drag) gets the notice.
  const insertPdfPaths = (paths: string[]): void => {
    const el = inputRef.current;
    const real = paths.filter(Boolean);
    if (real.length > 0 && !localPaths) { setImageError(localPathHint); return; }
    if (el && real.length > 0) {
      el.value = `${real.join(" ")} ${el.value}`;
      resizeInput();
    }
    if (real.length < paths.length) setImageError(DOC_NO_PATH);
  };
  const attachDroppedImages = (images: DroppedImage[]): void =>
    attachImages(images.map(({ path, mimeType, size, data }) => ({
      type: mimeType, size, path,
      read: () => data === undefined
        ? Promise.reject(new Error("not read"))
        : Promise.resolve({ attachment: { data, mimeType }, dataUrl: `data:${mimeType};base64,${data}` }),
    })));
  const attachImages = (sources: ImageSource[]): void => {
    // Stale errors clear at the start of a new attempt — never on individual read success,
    // which would wipe a same-batch rejection message before the user can read it.
    setImageError(null);
    const agent = isLiveAgent(mode) ? mode : undefined;
    for (const src of sources) {
      const problem = imageFileGuard(src.type, src.size, agent ? labelsInComposer() : pendingImages.length + reservedSlotsRef.current);
      if (problem) { setImageError(problem); continue; }
      reservedSlotsRef.current += 1;
      setImageReadsInFlight((n) => n + 1);
      void src.read()
        .then((img) => {
          if (agent) stageIntoLabel(img.attachment, agent);
          else setPendingImages((prev) => [...prev, img]);
        })
        .catch(() => setImageError("Couldn't read that image."))
        .finally(() => {
          reservedSlotsRef.current -= 1;
          setImageReadsInFlight((n) => n - 1);
        });
    }
  };
  // One document per chat (Bean mode): read, then handed to ChatSession, which pins it. A drop holding
  // two is refused outright. Doesn't clear the error row — attachFiles does, once per drop.
  const attachPdfs = (sources: PdfSource[]): void => {
    const src = sources[0];
    if (!src) return;
    const text = isTextDocument(src.filename);
    const problem = docFileGuard(src.filename, src.size, sources.length)
      ?? (!text || caps.textDocuments === "yes" ? null : caps.textDocuments === "unknown" ? "Waiting for the core…"
        : `The core on ${caps.host} is too old to read text files — update it to attach this one.`);
    if (problem) { setImageError(problem); return; }
    setImageReadsInFlight((n) => n + 1);
    void src.read()
      .then((data) => {
        const read = text ? readTextDocument(data) : undefined;
        if (read && "problem" in read) { setImageError(read.problem); return; }
        setPicker(null); // a new attachment, even one of the same name, voids a held pick
        // A shell path means nothing to a remote core's agents: no path, so a handoff gets the notice.
        onAttachPdf({ data, filename: src.filename || "document.pdf", size: src.size, path: localPaths ? src.path : "" });
      })
      .catch(() => setImageError(`Couldn't read that ${text ? "file" : "PDF"}.`))
      .finally(() => setImageReadsInFlight((n) => n - 1));
  };
  // Documents attach in Bean mode only; an agent gets the path as text instead.
  const isDoc = (f: File): boolean => !agentMode && isDocument(f.type, f.name);
  const attachFiles = (files: File[]): void => {
    const images = files.filter((f) => !isDocument(f.type, f.name));
    if (images.length > 0) attachImageFiles(images);
    else setImageError(null);
    const pdfs = files.filter((f) => isDocument(f.type, f.name)).map((f) => ({
      size: f.size, filename: f.name, path: window.bean.getPathForFile(f), read: () => readImageFile(f).then(({ attachment }) => attachment.data),
    }));
    if (agentMode) insertPdfPaths(pdfs.map((p) => p.path));
    else attachPdfs(pdfs);
  };
  // "Near bottom" tracked in a ref (the scroll handler runs constantly); the jump-down
  // button is state because it renders.
  const ownBottomRef = useRef(true);
  const atBottomRef = nearBottomRef ?? ownBottomRef;
  const [showJump, setShowJump] = useState(false);
  const translations = useTranslations();

  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setShowJump(false);
  };

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    atBottomRef.current = atBottom;
    if (atBottom) setShowJump(false);
  };

  // GPT-style follow: a message the user just sent always snaps to the bottom; anything
  // arriving while scrolled up shows the ↓ pill instead of yanking the view.
  useEffect(() => {
    if (items.length === 0) return;
    if (atBottomRef.current || items.at(-1)?.kind === "user") scrollToBottom();
    else setShowJump(true);
  }, [items]);

  // Grow/shrink the composer with its content (Shift+Enter adds lines). The cap is the CSS
  // `max-height` on .bean-input--composer alone — past it the textarea scrolls.
  const resizeInput = (): void => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
    // Every composer edit, typed or not (a drop, a label, a refill), comes through here: the
    // destination strip follows it, and a picker held on other text closes (the effect below).
    setDraft(el.value);
    const chips = labelPreviews(el.value, imageLabels);
    setLabelChips((prev) => (prev.length === chips.length && prev.every((c, i) => c.n === chips[i]!.n) ? prev : chips));
  };
  const removeLabel = (n: number): void => {
    const el = inputRef.current;
    if (!el) return;
    el.value = removeImageLabel(el.value, n);
    resizeInput();
  };

  // Keep the slash menu's current pick in view once the list outgrows its max-height.
  const slashMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    slashMenuRef.current?.querySelector(".bean-chip-menu-row--on")?.scrollIntoView?.({ block: "nearest" });
  }, [slashText, slashIndex]);

  const dropsText = (d: ChatDrop): d is DroppedImage[] => Array.isArray(d) && d.some((f) => isTextDocument(droppedName(f)));
  const takeDrop = (dropped: ChatDrop): void => {
    const el = inputRef.current;
    if (!el) return;
    // An agent gets a dropped text file as its path, like any other file.
    const drop = agentMode && dropsText(dropped) && dropped[0]!.name === undefined ? dropped[0]!.path : dropped;
    if (Array.isArray(drop)) { attachDropped(drop); return; }
    let text: string;
    if (typeof drop === "object") {
      const pre = skillPrefill(drop, localPaths);
      if (!pre) { setImageError(`"${drop.skill}" has no letters or digits to make a /skill: command from — rename the skill.`); return; }
      if (pre.refused) setImageError(localPathHint);
      text = pre.text;
      // The menu state of an earlier `/` would otherwise take Enter.
      setSlashText("");
    } else {
      // A file dropped on the avatar arrives as its path (a Windows `C:\` one looks like a scheme); a URL still goes in.
      if (!localPaths && (isLocalPath(drop) || !/^[a-z][a-z0-9+.-]*:/i.test(drop))) { setImageError(localPathHint); return; }
      text = `${drop} `;
    }
    // Prepend so a drop never clobbers whatever the user was already typing.
    el.value = `${text}${el.value}`;
    setDraft(el.value);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    resizeInput();
  };
  // A text file dropped on the avatar can open this window before a remote core's handshake says it
  // reads one. The window clears `prefillUrl` at once, so the drop is kept here until then — counted as
  // a file still being read, so nothing is sent without it.
  useEffect(() => {
    if (!prefillUrl) return;
    if (!dropsText(prefillUrl) || caps.textDocuments !== "unknown") { takeDrop(prefillUrl); return; }
    setHeldDrop(prefillUrl);
    setImageError("Waiting for the core…");
  }, [prefillUrl]);
  useEffect(() => {
    if (!heldDrop || caps.textDocuments === "unknown") return;
    setHeldDrop(undefined);
    setImageError(null);
    takeDrop(heldDrop);
  }, [heldDrop, caps.textDocuments]);

  // Discuss a seed (#1327): staged as the composer's quote, like a Reply — the typed text stays the
  // user's own, nothing is sent, and it stays in Home (a pushed prompt would open a task chat).
  const discuss = (seed: MindItem): void => {
    setSeedsOpen(false);
    const q = seedQuote(seed);
    if (q) setQuote(q);
    inputRef.current?.focus();
  };

  useEffect(() => {
    const el = inputRef.current;
    if (!refill || !el) return;
    el.value = el.value ? `${refill.text}\n${el.value}` : refill.text;
    setDraft(el.value);
    const back = (refill.images ?? []).map((a) => ({ attachment: a, dataUrl: `data:${a.mimeType};base64,${a.data}` }));
    if (back.length) setPendingImages((prev) => [...prev, ...back].slice(0, MAX_IMAGES_PER_MESSAGE));
    if (refill.quote) setQuote(refill.quote);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    resizeInput();
  }, [refill]);

  // A chat mounts with the composer focused — the window's first chat and every switched-to one.
  useEffect(() => { if (!hidden) inputRef.current?.focus(); }, [hidden]);
  // Folding the terminal hands focus back to the composer (the pane focuses its shell on open).
  const termMounted = useRef(false);
  useEffect(() => {
    if (!termMounted.current) { termMounted.current = true; return; }
    if (!terminalOpen && !hidden) inputRef.current?.focus();
  }, [terminalOpen]);

  // A remote core (#811): its host on the header; while it's unreachable the composer is read-only.
  const core = useCoreStatus();
  const offline = coreOffline(core);
  const coreName = coreNameOf(core);
  // ↑/↓ history position; null once you type or send.
  const recallRef = useRef<Recall | null>(null);
  const recalledRef = useRef(false);
  const submit = (): void => {
    const el = inputRef.current;
    if (!el || offline || imageReadsInFlight > 0 || preparing) return;
    // While Bean answers (#1435): a message queues; a command (or agent mode's case, Bean busy beside
    // a live session) keeps the draft and its images — return before clearing.
    const sending = routeOf(el.value, mode);
    if (busy && !canQueue && !liveOnly(sending)) return;
    // An `@name` the menu is completing, glued to the text after it (`@claude` typed in front of a draft):
    // Enter and Send both complete it — a space goes in — and send nothing.
    if (agentMenu?.length && activeEntry && "agent" in activeEntry && menuToken(el) === slashText && !/^(\s|$)/.test(el.value.slice(el.selectionStart))) {
      pickEntry(activeEntry);
      return;
    }
    // `/claude …` by habit (#1450): never runs, the draft stays for an `@claude` edit.
    const legacy = legacyAgentSlash(el.value, mode, { skills });
    setLegacyHint(legacy);
    if (legacy) return;
    // `@agent /skill` runs a composed prompt; Bean's image chips can't ride it — keep the draft and chips.
    const one = sending.mentioned && sending.to.length === 1 ? sending.to[0]! : undefined;
    if (one && isLiveAgent(one) && pendingImages.length > 0 && resolveSlash(sending.ask, one, { skills })) {
      setImageError(`Send @${one} /skill without images — attach them in the next message.`);
      return;
    }
    // While Bean answers only a message to agents goes; a switch or a /skill waits.
    if (busy && !liveOnly(sending) && (sending.mentioned || resolveSlash(el.value, mode, { skills }))) { setBusyHintFor(stopTarget?.key ?? ""); return; }
    // An agent's image labels mean nothing to Bean: refuse a Bean-bound send that holds them.
    const stray = !sending.to.includes("bean") ? [] : mappedImageLabels(el.value, imageLabels);
    if (stray.length > 0) {
      const one = stray.length === 1;
      const agent = imageLabels.get(stray[0]!)?.agent;
      setImageError(`${stray.map(imageLabel).join(", ")} ${one ? "was" : "were"} attached for ${agent ? AGENT_NAMES[agent] : "an agent"} — attach ${one ? "it" : "them"} again to show ${beanName}.`);
      return;
    }
    // Image-only sends are allowed; converse still needs some text on the turn.
    const text = el.value.trim() || (pendingImages.length > 0 ? "(image)" : pdf && !pdf.sent && !agentMode ? (isTextDocument(pdf.filename) ? "(file)" : "(PDF)") : "");
    if (!text) return;
    const images = pendingImages.map((p) => p.attachment);
    // Held (the project gate, a refusal): the draft, images, PDF and quote all stay.
    const pending = onSend(text, images.length > 0 ? images : undefined, quote);
    if (pending instanceof Promise) {
      // The composer is read-only meanwhile, so what settles is still the draft that was sent.
      setPreparing(true);
      void pending.then((v) => { setPreparing(false); settle(v); });
      return;
    }
    settle(pending);
  };
  const settle = (verdict: SendVerdict): void => {
    const el = inputRef.current;
    if (!el) return;
    if (verdict.kind === "held") {
      if (verdict.hint) setImageError(verdict.hint);
      if (verdict.reason === "gate") {
        setDraft(el.value);
        setPicker({ send: true, at: 0, draft: el.value });
        el.focus(); // a Send click took focus: the picker's keys live on the textarea
      }
      return;
    }
    // Off the record stays off the history too.
    if (!incognito) pushInputHistory(el.value.trim());
    recallRef.current = null;
    el.value = "";
    setDraft("");
    resizeInput();
    setSlashText("");
    setLegacyHint(undefined);
    setPendingImages([]);
    setImageError(null);
    setQuote(undefined);
  };

  // The inline project picker (#1511), in the destination strip's slot: opened by a gated send (`send`:
  // its pick then sends the draft) or by the strip's project control (a pick only sets the project).
  // pickerRef is the synchronous one-confirm guard: a click and an Enter in the same moment send once.
  // `draft` = the composer text it was opened on: any change since (typed, dropped, refilled) voids it.
  type Picker = { send: boolean; at: number; draft: string };
  const pickerRef = useRef<Picker | null>(null);
  const [picker, setPickerS] = useState<Picker | null>(null);
  const setPicker = (p: Picker | null): void => { pickerRef.current = p; setPickerS(p); };
  const pickerOpts = picker ? projectPickerOptions(projectsStatus, projects, projectState) : [];
  // Who the held draft would start — named from the text the picker was opened on.
  const pickerTo = picker ? routeOf(picker.draft, mode).to.filter(isLiveAgent) : [];
  const pickerFor = pickerTo.length ? pickerTo : routeAgents;
  const pickerAt = pickerOpts.length ? (((picker?.at ?? 0) % pickerOpts.length) + pickerOpts.length) % pickerOpts.length : -1;
  const choosePicker = (o: PickerOption): void => {
    const open = pickerRef.current;
    if (!open) return;
    if (o.action.kind === "retry") { onRetryProjects(); return; }
    // Revalidated on confirm: a project the catalog no longer has isn't picked.
    if (o.action.kind === "project" && o.action.path && !projects.some((p) => p.path === (o.action as { path: string }).path)) return;
    setPicker(null);
    inputRef.current?.focus();
    // The draft changed under it: nothing is picked or sent (the draft stays for a fresh Enter).
    if (inputRef.current?.value !== open.draft) return;
    // Refused (a session opened meanwhile pins another project): no send into a project you didn't pick.
    if (!(o.action.kind === "scratch" ? onUseScratch() : onPickProject(o.action.path))) return;
    // The send goes through the gate again: recipients, destination and any open pin re-checked.
    if (open.send) submit();
  };
  // The draft no longer the text the picker was opened on (any edit — see resizeInput): it closes.
  useEffect(() => { if (pickerRef.current && draft !== pickerRef.current.draft) setPicker(null); }, [draft]);
  // Editing what was held, a chat switch or going offline closes it quietly; the draft stays.
  useEffect(() => { if (pickerRef.current) setPicker(null); }, [pendingImages.length, labelChips.length, quote, pdf?.filename, hidden, offline]);

  // A `/` pick runs its command as if typed: a skill runs with no instruction. Mid-text it only
  // completes the skill name and keeps composing; an `@` pick always just completes the name.
  const pickEntry = (entry: SlashEntry | MentionEntry): void => {
    if (!inputRef.current) return;
    if (slashMid || "agent" in entry) {
      const el = inputRef.current;
      // A click can land after the caret left the `/word` (a drop moves it without an input event).
      if (menuToken(el) !== slashText) { setSlashText(""); return; }
      const next = ("agent" in entry ? mentionInsert : slashInsert)(el.value, el.selectionStart, slashText, entry.command);
      el.value = next.value;
      el.selectionStart = el.selectionEnd = next.caret;
      onComposerInput(el);
      resizeInput();
      el.focus();
      return;
    }
    inputRef.current.value = slashPick(inputRef.current.value, slashText, entry.command);
    // Re-sync the token to the replaced text: a blocked submit (an image still reading) leaves it in the composer.
    onComposerInput(inputRef.current);
    submit();
    inputRef.current.focus();
  };

  const droppedPath = (e: DragEvent): string | undefined => {
    const file = e.dataTransfer?.files?.[0];
    return file ? window.bean.getPathForFile(file) : undefined;
  };

  const dropPathIntoComposer = (e: DragEvent): void => {
    const files = [...(e.dataTransfer?.files ?? [])];
    // Image files (and in Bean mode PDFs and text files) become attachments Bean can read; everything else keeps
    // the existing insert-the-path behavior for project/URL drops.
    if (files.length > 0 && !hasFolder(e.dataTransfer) && files.every((f) => f.type.startsWith("image/") || isDoc(f))) {
      e.preventDefault();
      attachFiles(files);
      return;
    }
    const path = droppedPath(e);
    if (!path || !inputRef.current) return;
    e.preventDefault();
    if (!localPaths) { setImageError(localPathHint); return; }
    insertPath(path);
  };
  const insertPath = (path: string): void => {
    const el = inputRef.current;
    if (!el) return;
    const next = insertDroppedPath(el.value, path, el.selectionStart, el.selectionEnd);
    el.value = next.value;
    el.focus();
    el.setSelectionRange(next.cursor, next.cursor);
    resizeInput();
  };

  const pasteImages = (e: ClipboardEvent): void => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((i) => i.kind === "file" && !i.webkitGetAsEntry?.()?.isDirectory)
      .map((i) => i.getAsFile())
      // Agent mode still takes a pasted PDF (for its no-path notice), never a text file.
      .filter((f): f is File => f !== null && (f.type.startsWith("image/") || f.type === PDF_MIME || isDoc(f)));
    if (files.length === 0) return; // plain text paste — leave it to the textarea
    e.preventDefault();
    attachFiles(files);
  };

  // The newest run's avatar bobs while a turn is in flight — toggled on turn start/stop, not per chunk.
  const lastRunStart = items.findLastIndex((_, i) => startsAgentRun(items, i));
  // Reply/working bubbles sit in a row behind their agent's avatar, shown once per run of
  // consecutive same-agent bubbles (later ones keep the empty slot so they stay aligned).
  const agentRow = (it: ChatItem, i: number, bubble: ComponentChildren) => {
    const agent = itemAgent(it) ?? "bean";
    return (
      <div key={it.id} class="bean-chat-row">
        <span class="bean-chat-row-avatar">
          {startsAgentRun(items, i) ? <AgentAvatar agent={agent} bob={(busy || roster.some((r) => r.busy)) && i === lastRunStart} /> : null}
        </span>
        <div class="bean-chat-stack">{bubble}{translation(it)}</div>
      </div>
    );
  };
  const header = chatHeader({ live, status, model });
  const canReact = (it: ChatItem): boolean => !!onReact && offeredReactions(it, incognito).length > 0;
  // Reply is offered only while there's a composer to reply from.
  const quotable = (it: ChatItem) => (continued ? undefined : quoteOf(it));
  // One action bar on the bubble's top-right corner: the reactions, then Reply, Translate and Copy.
  const reactions = (it: ChatItem) => {
    const q = quotable(it);
    const source = translatableText(it);
    if (!q && source === undefined && !canReact(it)) return null;
    const actions = (
      <>
        {q ? (
          <button type="button" class="bean-reaction bean-reaction--icon bean-reaction--reply" aria-label="Reply to this message" title="Reply"
            onMouseDown={(e) => e.preventDefault()} // keeps the selection the click reads
            onClick={(e) => { setQuote(quoteOf(it, selectedIn(e.currentTarget.closest(".bean-bubble"))) ?? q); inputRef.current?.focus(); }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
          </button>
        ) : null}
        {source !== undefined ? <TranslateButton on={translations.shown.has(it.id)} onClick={() => translations.toggle(it.id, source)} /> : null}
        {source !== undefined ? <CopyButton class="bean-reaction bean-reaction--icon bean-reaction--copy" label="Copy" text={source} /> : null}
      </>
    );
    if (canReact(it)) return <ReactionBar item={it} incognito={incognito} busy={reactBusy} failed={reactFailed} onReact={onReact!}>{actions}</ReactionBar>;
    return <div class="bean-reactions"><div class="bean-reactions-card" role="group" aria-label="Message actions">{actions}</div></div>;
  };
  // A bubble with an action bar is its positioning box.
  const reactable = (it: ChatItem): string => (canReact(it) || quotable(it) || translatableText(it) !== undefined ? " bean-reactable" : "");
  // A shown translation, under its bubble (#1323) — renderer state only, never in the item.
  const translation = (it: ChatItem, user = false) => {
    const t = translations.shown.get(it.id);
    const source = translatableText(it);
    if (!t || source === undefined) return null;
    return <TranslationBubble t={t} beanName={beanName} user={user} follow={() => atBottomRef.current} onRetry={() => translations.retry(it.id, source)} />;
  };
  // Every message bubble's time, shown beside it on hover; a message saved before times were kept has none.
  const sentAt = (at: string | undefined) => (at ? <div class="bean-bubble-time">{clock(at)}</div> : null);
  const speaker = (it: ChatItem) => <span class="bean-sr-only">{agentLabel(itemAgent(it) ?? "bean", beanName)}: </span>;
  const quoteFrom = (q: ChatQuote): string => (q.from === "seed" ? "🌱 About a seed" : q.from === "user" ? "You" : agentLabel(q.from, beanName));
  // Scrolls the quoted message (or the rail's plan card) into view and flashes it; nothing when it has left the chat.
  const jumpTo = (id: string): void => {
    const el = id ? scrollRef.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`) : null;
    if (!el) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    el.classList.remove("bean-quote-flash");
    void el.offsetWidth; // restart the animation on a second click
    el.classList.add("bean-quote-flash");
    setTimeout(() => el.classList.remove("bean-quote-flash"), 1600);
  };
  const replyIcon = <svg class="bean-quote-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>;
  // The quoted message atop a sent bubble: click jumps back to it (a Seed's has nowhere to jump).
  const quotedInBubble = (q: ChatQuote) => (
    <button type="button" class="bean-quote" disabled={!q.id} title={q.id ? "Show the original message" : undefined} onClick={() => jumpTo(q.id)}>
      {q.from === "seed" ? null : replyIcon}
      {q.from === "seed"
        ? <span class="bean-quote-from"><span class="bean-sr-only">About seed: </span><span aria-hidden="true">{quoteFrom(q)}</span></span>
        : <span class="bean-quote-from"><span class="bean-sr-only">Replying to </span>{quoteFrom(q)}</span>}
      <span class="bean-quote-text">{q.text}</span>
    </button>
  );

  return (
    <div class={`bean-chat${pty && terminalOpen ? " bean-chat--term" : ""}`} hidden={hidden}>
      {/* Pinned below the drag band, not inside it — no drag region here. */}
      <div class="bean-chat-meta">
        <AgentAvatar agent={header.agent} size={18} />
        <span class="bean-chat-name">{agentLabel(header.agent, beanName)}</span>
        <span class="bean-chat-status">
          <span class={`bean-chat-state bean-chat-state--${header.status}`} />
          {header.status}
        </span>
        {core.kind === "remote" ? (
          <span class={`bean-chat-host${offline ? " bean-chat-host--off" : ""}`} title={`This chat runs on ${core.host}`}>{core.host}</span>
        ) : null}
        {showSeeds ? (
          <span class="bean-seeds-anchor">
            <button
              type="button" class={`bean-seeds-chip${activeSeeds(seeds.items).length > 0 ? " bean-seeds-chip--live" : ""}`} data-seeds-toggle aria-expanded={seedsOpen} aria-haspopup="dialog"
              title={`What ${beanName} is keeping an eye on`} onClick={() => { setRemindersOpen(false); setSeedsOpen((o) => !o); }}
            >
              {activeSeeds(seeds.items).length > 0 ? `Seeds · ${activeSeeds(seeds.items).length}` : "Seeds"}
            </button>
            {seedsOpen ? <SeedsPopover view={seeds} onDiscuss={discuss} onClose={() => setSeedsOpen(false)} /> : null}
          </span>
        ) : null}
        {showReminders ? (
          <span class="bean-seeds-anchor">
            <button
              type="button" class="bean-reminders-chip" data-reminders-toggle aria-expanded={remindersOpen} aria-haspopup="dialog"
              title="Pending reminders" onClick={() => { setSeedsOpen(false); setRemindersOpen((o) => !o); }}
            >
              {reminders.length > 0 ? `Reminders · ${reminders.length}` : "Reminders"}
            </button>
            {remindersOpen ? <RemindersPopover items={reminders} onClose={() => setRemindersOpen(false)} /> : null}
          </span>
        ) : null}
        <span class="bean-chat-meta-spacer" />
        {/* The linked-note chip replaces the model id (mockup 1d) — both don't fit. */}
        {linkedNote ? (
          <span class="bean-chat-notechip" title={`Saving from this chat updates "${linkedNote.title}" in place`}>
            <span class="bean-chat-notechip-title">{linkedNote.title}</span> · v{linkedNote.version}
            {onUnlink ? <button type="button" class="bean-chat-unlink" aria-label="Unlink note" onClick={onUnlink}>✕</button> : null}
          </span>
        ) : (
          <span class="bean-chat-model">
            {header.model ? `${modelName(header.model)}${header.effort ? ` · ${effortLabel(header.effort)}` : ""}` : ""}
          </span>
        )}
        <span class="bean-chat-meta-divider" />
        <button
          type="button"
          role="switch"
          class={`bean-chat-incognito${incognito ? " bean-chat-incognito--on" : ""}`}
          aria-checked={incognito}
          disabled={linked !== undefined}
          title={linked ? "Linked to Discord — unlink first."
            : home ? `Your chat with ${beanName} stays on the record — this opens a separate, off-the-record chat.`
            : notSaved && !incognito ? "This chat was off the record, so it stays out of history."
            : incognito ? "This chat won't be remembered or kept in history" : "Off the record — also removes this chat from history."}
          onClick={onToggleIncognito}
        >
          <span class="bean-switch" aria-hidden="true" />
          {notSaved && !incognito ? "Not saved" : "Off the record"}
        </button>
        {linked ? (
          <span class="bean-chat-linked">
            <button type="button" class={`bean-chat-linked-chip bean-chat-linked-chip--${linked.delivery?.state ?? "ok"}`} aria-haspopup="menu" aria-expanded={linkMenu}
              title={`Linked to the Discord thread #${linked.title}${linked.delivery && linked.delivery.state !== "ok" ? ` · ${deliveryLabel(linked.delivery)}` : ""}`}
              onClick={() => setLinkMenu((o) => !o)}>
              ⇄ #{linked.title}{linked.delivery && linked.delivery.state !== "ok" ? ` · ${deliveryLabel(linked.delivery)}` : ""}
            </button>
            {linkMenu ? (
              <div class="bean-chat-linked-menu" role="menu">
                <button type="button" role="menuitem" class="bean-btn bean-btn--ghost"
                  onClick={() => { setLinkMenu(false); onOpenLinked?.(linked.conversationId); }}>Open in Discord</button>
                {onUnlinkThread ? (
                  <button type="button" role="menuitem" class="bean-btn bean-btn--ghost" disabled={busy || offline}
                    onClick={() => {
                      setLinkMenu(false);
                      // Its open agent sessions stay with this chat (#1582).
                      const kept = roster.length > 0 ? ` The ${roster.map((r) => AGENT_NAMES[r.agent]).join(" and ")} session${roster.length > 1 ? "s stay" : " stays"} on ${coreName}.` : "";
                      if (confirm(`Unlink from #${linked.title}? Both keep their history. New messages won't cross over. This thread can't be linked again.${kept}`)) onUnlinkThread();
                    }}>Unlink</button>
                ) : null}
              </div>
            ) : null}
          </span>
        ) : continueButton}
        {onWorkDone ? (
          <button type="button" class="bean-chat-continue" title="Close this chat's work in the Dashboard" onClick={onWorkDone}>Done</button>
        ) : null}
        {pty ? <button
          type="button"
          class={`bean-chat-term-toggle${terminalOpen ? " bean-chat-term-toggle--on" : ""}`}
          aria-expanded={terminalOpen}
          aria-label="Terminal"
          title="Terminal (⌃`)"
          onClick={onToggleTerminal}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m7 10 3 2-3 2" /><path d="M13 15h4" /></svg>
        </button> : null}
      </div>
      <div class={`bean-chat-scroll${rail ? " bean-chat-scroll--rail" : ""}`} ref={scrollRef} onScroll={onScroll}>
        {items.length === 0 && home ? (
          <PanelEmptyState message={beanName}>
            <div class="bean-panel-empty-text">Sprouts set to post to your chat with {beanName} land here.</div>
          </PanelEmptyState>
        ) : items.length === 0 ? (
          <PanelEmptyState message="What are we brewing today?">
            <div class="bean-panel-empty-text">Ask {beanName} to do something, or just say hi.</div>
            {localPaths ? <div class="bean-panel-empty-text">{MOD_LABEL}-click a link or path to open it</div> : null}
          </PanelEmptyState>
        ) : null}
        {withDividers(items.map((it, i) => {
          // A run's outcome turn isn't the user's and its card already shows the state: nothing to draw.
          // Empty, not null, so a time divider due here still shows above Bean's answer.
          if (isOutcomeTurn(it)) return <></>;
          if (it.kind === "user") {
            // Its recipients plus a Retry still on the way to one it lost — Bean too on a shared row (#1513).
            const to = userTargets(it);
            const withBean = to.includes("bean") && (to.length > 1 || hasPending(it));
            const named: AgentId[] = [...new Set([...(withBean ? ["bean" as const] : []), ...to.filter(isLiveAgent), ...LIVE_AGENTS.filter((a) => it.pending?.[a] !== undefined)])];
            const multi = named.length > 1 ? named : undefined;
            const waits = (a: AgentId): boolean => (a === "bean" ? !!it.beanQueued : it.pending?.[a] !== undefined);
            const bubble = (
              <div class={`bean-bubble bean-bubble--user${reactable(it)}`} data-item-id={it.id}>
                {it.quote ? quotedInBubble(it.quote) : null}
                <span class="bean-sr-only">You: </span>
                {multi ? (
                  // Several recipients (#1512): each name with its own read mark, no caption to overflow.
                  <span class="bean-bubble-to"><span aria-hidden="true">→ </span><span class="bean-sr-only">to </span>
                    {multi.map((a, n) => (
                      <Fragment key={a}>
                        {n ? <span aria-hidden="true"> · </span> : null}
                        {AGENT_NAMES[a]}
                        <span aria-hidden="true">{a === "bean" ? (waits(a) ? " ⏳" : "") : waits(a) ? " ◌" : " ✓"}</span>
                        {waits(a) ? <span class="bean-sr-only">{a === "bean" ? ": waiting for its turn" : ": not read yet"}</span> : null}
                      </Fragment>
                    ))}
                  </span>
                ) : userTargets(it).some(isLiveAgent) ? <span class="bean-bubble-to"><span aria-hidden="true">→ </span><span class="bean-sr-only">to </span>{userTargets(it).map((a) => AGENT_NAMES[a]).join(", ")}</span> : null}
                <span class="bean-bubble-text">{it.display ?? it.text}</span>
                {!multi && (hasPending(it) || it.beanQueued) ? <span class="bean-sr-only"> (not read yet)</span> : null}
                {reactions(it)}
                {it.pdf ? <span class="bean-chat-file">📄 {it.pdf.name} · {formatSize(it.pdf.size)}</span> : null}
                {!it.images?.length && imageCount(it) ? <span class="bean-chat-file">🖼 {imageCount(it)} image{imageCount(it) === 1 ? "" : "s"}</span> : null}
                {it.images?.map((src) => (
                  <button type="button" class="bean-chat-thumb" title="Preview" onClick={() => setPreview({ dataUrl: src })}>
                    <img src={src} alt="attached image" />
                  </button>
                ))}
                {labelPreviews(`${it.text} ${it.display ?? ""}`, imageLabels).map(({ n, preview }) => (
                  <button type="button" class="bean-chat-thumb" title={`Preview ${imageLabel(n)}`} onClick={() => setPreview({ dataUrl: preview })}>
                    <img src={preview} alt={imageLabel(n)} />
                  </button>
                ))}
                {sentAt(it.at)}
              </div>
            );
            // Sent to an agent that hasn't picked it up yet (#746): the outline and caption sit on the
            // page surface, outside the accent fill.
            return (
              <Fragment key={it.id}>
                {!multi && (hasPending(it) || it.beanQueued) ? (
                  <div class="bean-pending">
                    {bubble}
                    <div class="bean-pending-caption" aria-hidden="true">Not read yet</div>
                  </div>
                ) : bubble}
                {translation(it, true)}
              </Fragment>
            );
          }
          if (it.kind === "reply") {
            return agentRow(it, i, (
              <div class={`bean-bubble bean-bubble--bean${reactable(it)}`} data-item-id={it.id}>
                {speaker(it)}
                {it.streaming ? <span class="bean-bubble--working">Working<span class="bean-dots"><span /><span /><span /></span></span> : null}
                {it.text || it.display ? <Markdown text={it.display ?? it.text} copyCode={!it.streaming} /> : null}
                {it.tail?.length ? (() => {
                  const total = it.stepCount ?? it.tail.length;
                  const earlier = total - it.tail.length;
                  return (
                    <details class="bean-agent-tail">
                      <summary>{total} step{total === 1 ? "" : "s"}</summary>
                      <pre>{earlier > 0 ? `… ${earlier} earlier step${earlier === 1 ? "" : "s"}\n${it.tail.join("\n")}` : it.tail.join("\n")}</pre>
                    </details>
                  );
                })() : null}
                {it.footer ? <div class="bean-agent-footer">{it.footer}</div> : null}
                <ImageRow images={it.images} agentImages={it.agentImages} onPreview={setPreview} />
                {sentAt(it.at)}
                {reactions(it)}
              </div>
            ));
          }
          if (it.kind === "working") {
            return agentRow(it, i, (
              <div class="bean-bubble bean-bubble--bean bean-bubble--working">
                {speaker(it)}{it.text}<span class="bean-dots"><span /><span /><span /></span>
                {stopTarget?.kind === "bean" ? (
                  <>
                    <button type="button" class="bean-status-action" title="Stop this turn (Esc Esc)"
                      disabled={stopTarget.stopping} onClick={onStopTurn}>{stopTarget.stopping ? "Stopping…" : "Stop"}</button>
                    {escHint("bean")}
                  </>
                ) : null}
              </div>
            ));
          }
          if (it.kind === "status") {
            const act = unsent?.get(it.id);
            if (act) {
              return (
                <div key={it.id} class={`bean-status bean-status--${it.tone}`}>
                  {it.text}
                  {([["resend", "Send again"], ...(act.edit ? [["edit", "Edit"]] : []), ["remove", "Remove"]] as ["resend" | "edit" | "remove", string][]).map(([what, label]) => (
                    <Fragment key={what}>{" · "}<button type="button" class="bean-status-action" disabled={offline} onClick={() => onUnsent?.(it.id, what)}>{label}</button></Fragment>
                  ))}
                </div>
              );
            }
            if (it.link) {
              const link = it.link;
              return (
                <div key={it.id} class={`bean-status bean-status--${it.tone} bean-chat-link-row`}>
                  {it.text}{" · "}
                  {link.action === "open"
                    ? <button type="button" class="bean-status-action" onClick={() => onOpenLinked?.(link.conversationId)}>Open in Discord</button>
                    : <button type="button" class="bean-status-action" disabled={offline || incognito} onClick={() => onLinkAction?.(it.id)}>{link.action === "retry" ? "Retry link" : "Check again"}</button>}
                </div>
              );
            }
            if (it.deliveryRetry && !continued) {
              return (
                <div key={it.id} class={`bean-status bean-status--${it.tone}`}>
                  {it.text}{retryWarning(items, it.deliveryRetry.rowId, it.deliveryRetry.agent)}
                  {" · "}
                  <button type="button" class="bean-status-action" disabled={offline} onClick={() => onRetryDelivery(it.id)}>Retry</button>
                </div>
              );
            }
            if (it.retry && it.id === retryRowId) {
              return (
                <div key={it.id} class={`bean-status bean-status--${it.tone}`}>
                  {it.text}
                  {" · "}
                  <button type="button" class="bean-status-action" disabled={busy} onClick={() => onRetryTurn(it.id)}>
                    {it.retry.edit ? "Edit & resend" : "Try again"}
                  </button>
                </div>
              );
            }
            if (it.receipt) {
              return (
                <div key={it.id} class={`bean-status bean-status--${it.tone}`}>
                  {it.text}
                  {!continued && canContinueLive(it, clis, openAgents) ? (
                    <>
                      {" · "}
                      <button type="button" class="bean-status-action" disabled={!!it.exiting}
                        title={it.exiting ? "Waiting for the agent to exit…" : it.receipt.label} onClick={() => onContinueLive(it.id)}>
                        Continue live
                      </button>
                    </>
                  ) : null}
                </div>
              );
            }
            if (!it.details?.length) return <div key={it.id} class={`bean-status bean-status--${it.tone}`}>{it.text === TRIM_NOTICE ? trimNoticeText(beanName) : it.text}</div>;
            return (
              <details key={it.id} class={`bean-status bean-status--${it.tone} bean-status--details`} open={it.open}>
                <summary>{it.text} ▸</summary>
                {it.details.map((d) => <div class="bean-status-detail">{d}</div>)}
              </details>
            );
          }
          if (it.kind === "post" && (it.postKind === "pulse" || it.postKind === "reminder")) {
            // Bean's own check-in (#1159) or fired reminder (#1344): a plain Bean bubble — no sprout head,
            // no cards. A check-in's caption opens Seeds; a reminder's body already says when it was due.
            const caption = `${beanName} noticed`;
            return (
              <div key={it.id} class="bean-chat-row">
                <span class="bean-chat-row-avatar"><AgentAvatar agent="bean" /></span>
                <div class="bean-chat-stack">
                  <div class={`bean-bubble bean-bubble--bean bean-pulse${reactable(it)}`} data-item-id={it.id}>
                    <span class="bean-sr-only">{beanName}: </span>
                    <Markdown text={it.text} copyCode />
                    {it.postKind === "reminder" ? null : showSeeds
                      ? <button type="button" class="bean-pulse-caption" data-seeds-toggle title="Open Seeds" onClick={() => setSeedsOpen(true)}>{caption}</button>
                      : <div class="bean-pulse-caption">{caption}</div>}
                    {sentAt(it.at)}
                    {reactions(it)}
                  </div>
                  {translation(it)}
                </div>
              </div>
            );
          }
          if (it.kind === "post") {
            // Drained together = one batch: its first post renders the whole fold, the rest nothing.
            const batch = it.batch === undefined ? [it] : items.filter((x): x is typeof it => x.kind === "post" && x.batch === it.batch);
            if (batch[0] !== it) return null;
            const one = (p: typeof it) => <Fragment key={p.id}>{p === batch[0] ? null : divider(p.id)}{(
              <div key={p.id} class="bean-chat-row">
                <span class="bean-chat-row-avatar"><AgentAvatar agent="bean" /></span>
                <div class="bean-chat-stack">
                  <div class={`bean-bubble bean-bubble--bean bean-post${reactable(p)}`} data-item-id={p.id}>
                    <div class="bean-post-head">🌱 {p.sprout}</div>
                    <Markdown text={p.text} copyCode />
                    {sentAt(p.at)}
                    {reactions(p)}
                  </div>
                  {translation(p)}
                </div>
              </div>
            )}</Fragment>;
            if (batch.length < 2) return one(it);
            return (
              <details key={it.id} class="bean-post-batch" open>
                <summary>While you were away · {batch.length}</summary>
                {batch.map(one)}
              </details>
            );
          }
          if (it.kind === "dm") {
            // The owner's DM exchange (#1000), labelled with its surface: Reply (#1307), reactions on Bean's
            // rows (#1309), and an owner line shows the quote it replied to on its platform.
            const via = `via ${it.via === "discord" ? "Discord" : "Teams"}`;
            if (it.role === "status") return <div key={it.id} class="bean-status bean-status--info">{it.text} · {via}</div>;
            if (it.role === "user") {
              return (
                <div key={it.id} class="bean-dm">
                  <div class={`bean-bubble bean-bubble--user${reactable(it)}`} data-item-id={it.id}>
                    {it.quote ? quotedInBubble(it.quote) : null}
                    {it.name ? <strong>{it.name}: </strong> : <span class="bean-sr-only">You ({via}): </span>}<span class="bean-bubble-text">{it.text}</span>
                    {sentAt(it.at)}
                    {reactions(it)}
                  </div>
                  {translation(it)}
                  <div class="bean-dm-via" aria-hidden="true">{via}</div>
                </div>
              );
            }
            const agent = it.role === "agent" ? it.agent ?? "bean" : "bean";
            return (
              <div key={it.id} class="bean-chat-row">
                <span class="bean-chat-row-avatar"><AgentAvatar agent={agent} /></span>
                <div class="bean-chat-stack">
                  <div class={`bean-bubble bean-bubble--bean${reactable(it)}`} data-item-id={it.id}>
                    <span class="bean-sr-only">{agentLabel(agent, beanName)}: </span>
                    <div class="bean-post-head">{via}</div>
                    <Markdown text={it.text} copyCode />
                    {sentAt(it.at)}
                    {reactions(it)}
                  </div>
                  {translation(it)}
                </div>
              </div>
            );
          }
          if (it.kind === "task-link") {
            return (
              <div key={it.id} class="bean-status bean-status--done bean-chat-continued">
                Moved to a task chat · {it.title}{" "}
                <button type="button" class="bean-status-action" aria-label={`Open task chat ${it.title}`} onClick={() => onOpenTask?.(it.threadId)}>Open</button>
              </div>
            );
          }
          if (it.kind === "continued") {
            return (
              <div key={it.id} class="bean-status bean-status--done bean-chat-continued">
                Continued in Discord · {it.title}{" "}
                {onReconnect ? (
                  <>
                    <button type="button" class="bean-status-action" disabled={busy || offline} onClick={onReconnect}>Reconnect here</button>{" "}
                    <button type="button" class="bean-status-action" onClick={onOpenContinued}>View thread</button>
                  </>
                ) : <button type="button" class="bean-status-action" onClick={onOpenContinued}>Open thread</button>}
              </div>
            );
          }
          if (it.kind === "memory") {
            const facts = it.saved.map((m) => (m.category ? `${m.text} (${m.category})` : m.text)).join("; ");
            return (
              <div key={it.id} class={`bean-status bean-status--${it.state === "undone" ? "info" : "done"}`}>
                {it.state === "undone" ? `Forgot: ${facts}` : `Remembered: ${facts}`}
                {it.state === "undone" || it.state === "kept" ? null : (
                  <button type="button" class="bean-status-action" disabled={it.state === "undoing"} onClick={() => onMemoryUndo(it.id)}>Undo</button>
                )}
              </div>
            );
          }
          if (it.kind === "forgot") {
            const tone = it.state === "error" ? "error" : it.state === "restored" ? "info" : "done";
            return (
              <div key={it.id} class={`bean-status bean-status--${tone} bean-status--forgot`}>
                {it.state === "restored" ? `🧠 Restored — ${it.text}` : `🧠 Forgot — ${it.text}`}
                {it.state === "error" ? ` · Couldn't restore: ${it.error ?? "unknown error"}` : null}
                {it.state === "saved" || it.state === "undoing" || it.state === "error" ? (
                  <button type="button" class="bean-status-action" disabled={it.state === "undoing"} onClick={() => onForgetUndo(it.id)}>Undo</button>
                ) : null}
              </div>
            );
          }
          if (it.kind === "note") {
            return (
              <CardRow key={it.id} onInput={() => onCardInput?.(it.id)}>
                <NoteCard
                  note={it.note}
                  state={it.state}
                  linkedVersion={it.note.slug !== undefined && it.note.slug === linkedNote?.slug ? linkedNote.version : undefined}
                  imageCount={it.images?.length ?? imageCount(it)}
                  actedBy={it.actedBy}
                  blocked={opBlocked("roomCard")}
                  onEdit={(edited) => onCardEdit(it.id, { kind: "note", ...edited })}
                  onSave={(edited, asNew, includeImages) => onCardConfirm(it.id, { edits: { kind: "note", ...edited }, ...(asNew ? { asNew } : {}), ...(includeImages ? { includeImages } : {}) })}
                  onDismiss={() => onCardDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "skill") {
            return (
              <CardRow key={it.id} onInput={() => onCardInput?.(it.id)}>
                <SkillCard
                  skill={it.skill}
                  skills={skills}
                  state={it.state}
                  actedBy={it.actedBy}
                  blocked={opBlocked("roomCard")}
                  onEdit={(edited) => onCardEdit(it.id, { kind: "skill", ...edited })}
                  onSave={(edited) => onCardConfirm(it.id, { edits: { kind: "skill", ...edited } })}
                  onDismiss={() => onCardDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "todo") {
            return (
              <CardRow key={it.id}>
                <TodoCard
                  todo={it.todo}
                  state={it.state}
                  {...(it.result ? { result: it.result } : {})}
                  {...(it.state === "done" ? { outcome: sproutOutcome(it), ...(it.open ? { open: it.open } : {}) } : {})}
                  canForce={canForce}
                  blocked={opBlocked("roomCard") ?? (notSaved ? OFF_RECORD_TODO : undefined)}
                  onRun={(force) => onCardConfirm(it.id, { do: force ? "force" : "confirm" })}
                  onQueue={() => onCardConfirm(it.id, { do: "queue" })}
                  onDismiss={() => onTodoDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "send") {
            return (
              <CardRow key={it.id} onInput={() => onCardInput?.(it.id)}>
                <SendCard
                  card={it.card}
                  state={it.state}
                  blocked={opBlocked("roomCard")}
                  onSend={(optionId) => onCardConfirm(it.id, { edits: { kind: "send", pick: optionId } })}
                  onDismiss={() => onCardDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "coordination") {
            return (
              <CardRow key={it.id}>
                <CoordinationProposalCard
                  card={it.card}
                  state={it.state}
                  {...(it.notice ? { notice: it.notice } : {})}
                  blocked={opBlocked("roomCard")}
                  onConfirm={() => onCardConfirm(it.id)}
                  onCancel={() => onCardDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "routine") {
            return (
              <CardRow key={it.id}>
                <RoutineDraftCard
                  card={it.card}
                  state={it.state}
                  blocked={opBlocked("roomCard")}
                  onSave={() => onCardConfirm(it.id)}
                  onDismiss={() => onCardDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "sprout") {
            return (
              <CardRow key={it.id}>
                <SproutRunCard
                  plan={it.plan}
                  state={it.state}
                  result={it.result}
                  {...(it.state === "done" ? { outcome: sproutOutcome(it), ...(it.open ? { open: it.open } : {}) } : {})}
                  canForce={canForce}
                  blocked={opBlocked("roomCard")}
                  onTrigger={(force) => onCardConfirm(it.id, { do: force ? "force" : "confirm" })}
                  onDismiss={() => onSproutDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "plan") return <CardRow key={it.id}>{renderPlan(it)}</CardRow>;
          if (it.kind === "offer") {
            // Once confirmed, what it was confirmed with (maybe on another computer).
            const agent = it.state === "pending" ? offerAgent(clis) : it.offer.cli ?? offerAgent(clis);
            const launch: ReturnType<typeof offerLaunch> = it.state === "pending" ? offerLaunch(it.offer.projectPath) : { projectPath: it.offer.projectPath, model: it.offer.model };
            return (
              <CardRow key={it.id}>
                <LiveOfferCard
                  offer={it.offer}
                  agent={agent}
                  projectName={projectName(launch.projectPath)}
                  modelName={launch.model ? modelName(launch.model) : undefined}
                  effortName={launch.effort ? effortLabel(launch.effort) : undefined}
                  state={it.state === "pending" && confirming?.has(it.id) ? "starting" : it.state}
                  error={it.error}
                  actedBy={it.actedBy}
                  blocked={opBlocked("roomAgentSend")}
                  onStart={() => { if (agent) onCardConfirm(it.id, { edits: { kind: "offer", cli: agent, ...launch } }); }}
                  onDismiss={() => onOfferDismiss(it.id)}
                />
              </CardRow>
            );
          }
          if (it.kind === "delegate") {
            // Every project, the skill's assigned ones first.
            const skillName = it.proposal.skillName;
            const assignedFirst = skillName
              ? [...projects].sort((a, b) => Number(!!b.skills?.includes(skillName)) - Number(!!a.skills?.includes(skillName)))
              : projects;
            return (
              <DelegateCard
                key={it.id}
                item={it}
                blocked={opBlocked("roomCard")}
                confirming={confirming?.has(it.id)}
                cliOptions={clis}
                delegateCli={delegateCli}
                modelOptions={runModels}
                projectOptions={assignedFirst}
                lastUsedModel={skillName ? lastUsedModels[skillName] : undefined}
                lastUsedEffort={skillName ? lastUsedEfforts?.[skillName] : undefined}
                autoFocus={it.id === autoFocusDelegateId}
                onReturnFocus={() => inputRef.current?.focus()}
                browser={skills.find((s) => s.name === skillName)?.browser === true}
                onConfirm={(edited, choice) => onDelegateConfirm(it.id, edited, choice)}
                onDismiss={() => onDelegateDismiss(it.id)}
                onCancelTask={() => onDelegateCancelTask(it.id)}
                onPreview={setPreview}
                notSaved={notSaved}
                onEdited={() => onCardInput?.(it.id)}
                granted={it.id === grantCardId}
                onRunAgain={it.id === runAgainCardId ? () => onDelegateRunAgain(it.id) : undefined}
                onContinueLive={!continued && canContinueLive(it, clis, openAgents) ? () => onContinueLive(it.id) : undefined}
              />
            );
          }
          if (it.kind === "summary") return null; // model history only (#975); ChatSession filters it out
          if (it.kind !== "proposal") return <UnknownRow key={(it as ChatItem).id} row={it} />; // a newer core's (#1890)
          return (
            <CardRow key={it.id} onInput={() => onCardInput?.(it.id)}>
              <ProposalCard
                run={it.run}
                state={it.state}
                onConfirm={(edited) => onConfirm(it.id, edited, it.run)}
                onCancel={() => onCancel(it.id)}
              />
            </CardRow>
          );
        }))}
      </div>
      {/* After the transcript, so Shift+Tab from the composer meets it before the card it stands in for. */}
      {rail ? <PlanRail key={rail.id} item={rail} items={items} scrollRef={scrollRef} onShow={() => jumpTo(rail.id)} /> : null}
      {linked?.delivery?.state === "unreachable" && onUnlinkThread ? (
        <div class="bean-status bean-status--error bean-chat-unreachable">
          Can't reach #{linked.title} in Discord (deleted or no access).{" "}
          <button type="button" class="bean-status-action" disabled={busy || offline}
            onClick={() => { if (confirm(`Unlink from #${linked.title}? This chat keeps its history.`)) onUnlinkThread(); }}>Unlink</button>
        </div>
      ) : null}
      {onReopen ? (
        <div class="bean-status bean-status--info bean-chat-reopen">
          This chat was closed on the core while you were away — copy anything unsent, then reopen it to pick up its agent session.{" "}
          <button type="button" class="bean-status-action" disabled={offline} onClick={onReopen}>Reopen</button>
        </div>
      ) : null}
      {/* owner changed (#1581): read-only until Unlink */}
      {linked?.delivery?.state === "owner-changed" ? (
        <div class="bean-status bean-status--info bean-chat-owner-changed">
          This thread belongs to a different Discord owner now — unlink to keep chatting here.{" "}
          {onUnlinkThread ? <button type="button" class="bean-status-action" disabled={offline} onClick={onUnlinkThread}>Unlink</button> : null}
        </div>
      ) : null}
      {room ? <RoomNotices meta={room} offline={offline} onRetrySave={() => onRetrySave?.()} /> : null}
      {/* continued: read-only; the transcript's "Continued in Discord" row carries the link */}
      {continued || linked?.delivery?.state === "owner-changed" ? null : (
      <div class="bean-chat-input">
        {showJump || homePosts ? (
          <button
            type="button" class="bean-jump-down" aria-label={homePosts ? "New posts" : "Jump to latest"}
            onClick={() => scrollToBottom()}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></svg>
          </button>
        ) : null}
        {botHeld ? (
          <div class="bean-agent-banner bean-agent-banner--bot" title={botHeldTip(coreName)}>
            <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
            <AgentAvatar agent={botHeld} size={16} />
            <span>{botHeldText(botHeld)}</span>
            {agentEscHint(botHeld)}
            {onBotStop ? <button type="button" class="bean-status-action" title="Stop the session in Discord (Esc Esc)" onClick={onBotStop}>Stop</button> : null}
            {onBotContinue ? <button type="button" class="bean-status-action" disabled={offline} onClick={onBotContinue}>Continue live here</button> : null}
          </div>
        ) : botEnded && roster.length === 0 ? (
          <div class="bean-agent-banner bean-agent-banner--bot">
            <AgentAvatar agent={botEnded} size={16} />
            <span>{botEndedText(botEnded)}</span>
            {onBotContinue ? <button type="button" class="bean-status-action" disabled={offline} onClick={onBotContinue}>Continue live</button> : null}
          </div>
        ) : null}
        {roster.length === 1 ? (() => {
          const r = roster[0]!;
          return (
            <div class="bean-agent-banner">
              <span class="bean-agent-banner-dot" aria-hidden="true">●</span>
              <AgentAvatar agent={r.agent} size={16} />
              <span>
                {AGENT_NAMES[r.agent]}{r.projectPath !== undefined ? ` · ${placeName(r.projectPath)}` : ""}
                {r.model ? ` · ${modelName(r.model)}${r.effort ? ` · ${effortLabel(r.effort)}` : ""}` : ""}
              </span>
              {linkedHint(r)}
              {agentEscHint(r.agent)}
              {r.busy ? (
                <button
                  type="button"
                  class="bean-status-action"
                  title="Stop this turn — session stays open (Esc Esc)"
                  disabled={r.stopping}
                  onClick={() => onStopAgent(r.agent)}
                >{r.stopping ? "Stopping…" : "Stop"}</button>
              ) : null}
              <button type="button" class="bean-status-action" onClick={() => onEndAgent(r.agent)}>End</button>
            </div>
          );
        })() : roster.length > 1 ? (
          // Two or more open (#1453): one chip each — the addressed one outlined — sharing one project.
          <div class="bean-agent-banner bean-agent-roster" role="group" aria-label="Open agents">
            {roster.map((r) => {
              // The running session's model/effort (#1514) — tag + tooltip only when it has one.
              const picks = r.model ? `${modelName(r.model)}${r.effort ? ` · ${effortLabel(r.effort)}` : ""}` : "";
              return (
              <span key={r.agent} class={`bean-agent-roster-chip${r.agent === mode ? " bean-agent-roster-chip--on" : ""}`}
                title={picks ? `${AGENT_NAMES[r.agent]} · ${picks}` : undefined}>
                <AgentAvatar agent={r.agent} size={16} />
                <span>{AGENT_NAMES[r.agent]}</span>
                {picks ? <span class="bean-agent-roster-model">{picks}</span> : null}
                <span class="bean-agent-banner-hint">{r.busy || r.stopping ? "working" : "idle"}</span>
                {linkedHint(r)}
                {r.busy ? (
                  <button type="button" class="bean-status-action" title={`Stop ${AGENT_NAMES[r.agent]}'s turn — its session stays open`}
                    disabled={r.stopping} onClick={() => onStopAgent(r.agent)}>{r.stopping ? "Stopping…" : "Stop"}</button>
                ) : null}
                <button type="button" class="bean-agent-roster-end" aria-label={`End ${AGENT_NAMES[r.agent]}`} title={`End ${AGENT_NAMES[r.agent]}`}
                  onClick={() => onEndAgent(r.agent)}>×</button>
              </span>
              );
            })}
            <span class="bean-agent-banner-hint">{placeName(rosterProject ?? agentProject)}</span>
            {stopTarget?.agent ? agentEscHint(stopTarget.agent) : null}
            {multiBusyHint ? <span class="bean-agent-banner-hint" role="status">Several agents working — stop each in the roster</span> : null}
            {onToggleRelay ? (
              <button type="button" role="switch" class="bean-agent-relay" aria-checked={relay !== undefined} onClick={onToggleRelay}
                title="Each finished reply goes to the next agent, until they have nothing to add. Stop pauses it.">
                <span class="bean-switch" aria-hidden="true" />
                Let them talk{relay ? ` · ${relay.paused ? "paused" : `${relay.passed} of ${relay.max}`}` : ""}
              </button>
            ) : null}
            <button type="button" class="bean-status-action" onClick={onEndAll}>End all</button>
          </div>
        ) : null}
        {endedAgents?.length ? (
          <div class="bean-agent-banner bean-agent-roster" role="group" aria-label="The plan's agents">
            {endedAgents.map((a) => (
              <span key={a} class="bean-agent-roster-chip">
                <AgentAvatar agent={a} size={16} />
                <span>{AGENT_NAMES[a]}</span>
                <span class="bean-agent-banner-hint">ended — resumes with the plan</span>
              </span>
            ))}
          </div>
        ) : null}
        {planBar}
        {!relay && alsoWorking(mode, roster) ? <div class="bean-status bean-status--info">{alsoWorking(mode, roster)}</div> : null}
        {agentMode && incognito ? (
          <div class="bean-status bean-status--info">Off the record covers {beanName} only — {agentName} keeps its own transcript.</div>
        ) : null}
        {menu?.length ? (
          <div ref={slashMenuRef} class="bean-chip-menu-list bean-slash-menu" role="listbox" aria-label="Commands">
            {menu.map((e, i) => (
              <>
                {e.kind !== menu[i - 1]?.kind ? <div class="bean-chip-menu-hint">{SECTION_TITLES[e.kind]}</div> : null}
                <button
                  type="button"
                  role="option"
                  aria-selected={e === activeEntry}
                  class={`bean-chip-menu-row${e === activeEntry ? " bean-chip-menu-row--on" : ""}`}
                  // Keep focus in the composer so Enter/Tab still reach it after a hover-click.
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => pickEntry(e)}
                >
                  <span class="bean-chip-menu-row-title">
                    {e.command}{" "}
                    <span class="bean-chip-menu-caption">{e.caption}</span>
                  </span>
                </button>
              </>
            ))}
          </div>
        ) : null}
        {agentMenu?.length ? (
          <div ref={slashMenuRef} class="bean-chip-menu-list bean-slash-menu" role="listbox" aria-label="Agents">
            <div class="bean-chip-menu-hint">Agents</div>
            {agentMenu.map((e) => (
              <button
                type="button"
                role="option"
                aria-selected={e === activeEntry}
                class={`bean-chip-menu-row${e === activeEntry ? " bean-chip-menu-row--on" : ""}`}
                onMouseDown={(ev) => ev.preventDefault()}
                onClick={() => pickEntry(e)}
              >
                <span class="bean-chip-menu-row-title">
                  <AgentAvatar agent={e.agent} size={16} />{agentLabel(e.agent, beanName)}{" "}
                  <span class="bean-chip-menu-caption">{e.command}{e.state ? ` · ${e.state}` : ""}</span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {legacyHint ? <div class="bean-status bean-status--info">{`Use @${legacyHint} — / is for skills now.`}</div> : null}
        {coreNotice && !agentMode ? <div class="bean-status bean-status--error" role="status">{coreNotice}</div> : null}
        {imageError ? <div class="bean-status bean-status--error">{imageError}</div> : null}
        {busy && busyHintFor === (stopTarget?.key ?? "") ? <div class="bean-status bean-status--info">{beanName} is still answering — send the command once the reply is in.</div> : null}
        {pdf && !agentMode ? (
          <div class="bean-chat-pending-images">
            <span class="bean-chat-pending-file" title={pdf.sent ? `${beanName} reads it on every turn until you remove it` : undefined}>
              📄 {pdf.filename} · {formatSize(pdf.size)}
              {localPaths && pdf.path && isTextDocument(pdf.filename) ? (
                <button type="button" class="bean-chat-file-path" disabled={preparing} onClick={() => { onRemovePdf(); insertPath(pdf.path); }}>Use path instead</button>
              ) : null}
              <button type="button" aria-label={`Remove ${pdf.filename}`} onClick={onRemovePdf}>✕</button>
            </span>
          </div>
        ) : null}
        {labelChips.length > 0 ? (
          <div class="bean-chat-pending-images">
            {labelChips.map(({ n, preview }) => (
              <span class="bean-chat-pending-image" title={imageLabel(n)}>
                <img src={preview} alt={imageLabel(n)} />
                <button type="button" aria-label={`Remove ${imageLabel(n)}`} onClick={() => removeLabel(n)}>✕</button>
              </span>
            ))}
          </div>
        ) : null}
        {pendingImages.length > 0 ? (
          <div class="bean-chat-pending-images">
            {pendingImages.map((img, i) => (
              <span class="bean-chat-pending-image">
                <img src={img.dataUrl} alt="pending attachment" />
                <button
                  type="button"
                  aria-label="Remove image"
                  onClick={() => setPendingImages((prev) => prev.filter((_, j) => j !== i))}
                >✕</button>
              </span>
            ))}
          </div>
        ) : null}
        {quote ? (
          <div class="bean-quote-draft">
            {quote.from === "seed" ? null : replyIcon}
            <button type="button" class="bean-quote-draft-body" disabled={!quote.id} title={quote.id ? "Show the original message" : undefined} onClick={() => jumpTo(quote.id)}>
              {quote.from === "seed" ? null : <><span class="bean-quote-draft-label">Replying to</span>{" "}</>}
              <span class="bean-quote-from">{quoteFrom(quote)}</span>
              <span class="bean-quote-text">{quote.text}</span>
            </button>
            {home && onOpenAsTask ? (
              <button type="button" class="bean-status-action bean-quote-draft-task" disabled={offline}
                title="Open a task chat about this, with what it needs from here"
                onClick={() => { if (onOpenAsTask(quote)) setQuote(undefined); }}>↗ Open as task</button>
            ) : null}
            <button type="button" class="bean-quote-draft-close" aria-label="Cancel reply" title="Cancel reply (Esc)"
              onClick={() => { setQuote(undefined); inputRef.current?.focus(); }}>✕</button>
          </div>
        ) : null}
        <div class="bean-chat-input-shell">
          {picker ? (
            <div class="bean-dest-strip bean-project-picker">
              <span class="bean-agent-banner-hint" aria-live="polite">{pickerOpts.length === 0
                ? `Loading projects from ${coreName}…`
                : projectsStatus === "error" ? `Couldn't load projects from ${coreName} ·` : `Pick a project for ${pickerFor.length ? pickerFor.map((a) => AGENT_NAMES[a]).join(" · ") : "the agent"}:`}</span>
              <span role="listbox" id={`${pickerId}-list`} aria-label="Projects">
                {pickerOpts.map((o, i) => (
                  <button type="button" role="option" id={`${pickerId}-${i}`} aria-selected={i === pickerAt}
                    class={`bean-project-option${i === pickerAt ? " bean-project-option--on" : ""}`}
                    onMouseDown={(ev) => ev.preventDefault()} onClick={() => choosePicker(o)}>{o.label}</button>
                ))}
              </span>
            </div>
          ) : routeAgent ? (
            <div class="bean-dest-strip">
              <span>→ {routeAgents.length > 1 ? `${routeAgents.map((a) => AGENT_NAMES[a]).join(" · ")} · this message only`
                : `${AGENT_NAMES[routeAgent]}${route.switches ? ` — you'll keep talking to ${AGENT_NAMES[routeAgent]}` : ""}`} in </span>
              {projectLocked ? <span title={projectLocked}>{placeName(rosterProject ?? agentProject)}</span>
                : projectsStatus === "loaded" && projects.length === 0
                  ? <span title="No projects configured — agents run in Bean's scratch folder (add projects in Projects)">Scratch</span>
                  : (
                    <button type="button" class="bean-status-action bean-dest-project" disabled={offline}
                      onMouseDown={(ev) => ev.preventDefault()}
                      onClick={() => { setPicker({ send: false, at: 0, draft: inputRef.current?.value ?? "" }); inputRef.current?.focus(); }}>
                      {projectState.status === "established" ? (projectState.path ? placeName(projectState.path) : "Scratch") : "Choose project"} ▾
                    </button>
                  )}
            </div>
          ) : null}
          <textarea
            ref={inputRef}
            class="bean-input bean-input--composer"
            rows={1}
            readOnly={offline || preparing || locked}
            aria-controls={picker ? `${pickerId}-list` : undefined}
            aria-activedescendant={picker && pickerAt >= 0 ? `${pickerId}-${pickerAt}` : undefined}
            placeholder={locked ? "This chat is read-only" : offline ? `Waiting for ${core.kind === "remote" ? core.host : "the core"}…` : (!agentMode ? `Message ${beanName} · type / for skills` : live
              ? `Message ${agentName}…`
              : `Message ${agentName}… (${beanName} will hand over up to ${Math.min(handoffItems(items).filter((h) => h.text.trim()).length, HANDOFF_ITEMS)} messages)`)
              + (liveAgents.length ? " · @ for agents" : "")}
            onInput={(e) => {
              recallRef.current = null; resizeInput(); onComposerInput(e.target as HTMLTextAreaElement);
              if (pickerRef.current) setPicker(null);
            }}
            onPaste={pasteImages}
            onDragOver={(e) => { if (droppedPath(e)) e.preventDefault(); }}
            onDrop={dropPathIntoComposer}
            onBlur={disarmEsc}
            // The caret can leave the `/word` without an input event: follow it.
            onClick={(e) => onComposerInput(e.currentTarget)}
            onKeyUp={(e) => {
              // A recalled `/command` is a sent message, not a menu to open.
              if (recalledRef.current) { recalledRef.current = false; return; }
              if (/^(Arrow|Home|End|Page)/.test(e.key)) onComposerInput(e.currentTarget);
            }}
            onKeyDown={(e) => {
              // IME-safe: Enter/arrows while composing belong to the input method.
              if (e.isComposing || e.keyCode === 229) return;
              // The project picker owns ↑/↓/Tab/Enter/Esc while open — before menus, recall, quote cancel and Esc Esc.
              if (picker) {
                if (e.key === "Escape") { e.preventDefault(); setPicker(null); return; }
                if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Tab") {
                  e.preventDefault();
                  setPicker({ ...picker, at: pickerAt + (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1) });
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  const o = pickerOpts[pickerAt];
                  if (!e.repeat && o) choosePicker(o);
                  return;
                }
              }
              // A menu whose `/word` the caret has left is stale: this key is not a pick.
              const live = !!slashText && menuToken(e.currentTarget) === slashText;
              if (slashText && !live) setSlashText("");
              if (live && pickable.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                const at = activeEntry ? pickable.indexOf(activeEntry) : 0;
                setSlashIndex(at + (e.key === "ArrowDown" ? 1 : -1));
                return;
              }
              if (live && pickable.length && e.key === "Escape") { e.preventDefault(); setSlashText(""); return; }
              if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !offline) {
                const el = e.currentTarget;
                const step = recallStep(el, e.key === "ArrowUp", recallRef.current, readInputHistory());
                if (step) {
                  e.preventDefault();
                  if (escArmed) disarmEsc();
                  if (slashText) setSlashText("");
                  recalledRef.current = true;
                  recallRef.current = step.state;
                  el.value = step.value;
                  setDraft(el.value);
                  el.selectionStart = el.selectionEnd = step.caret;
                  resizeInput();
                  return;
                }
              }
              // A staged quote goes before Esc Esc arms a Stop (#1514): picker > menu > quote > Stop.
              if (e.key === "Escape" && quote) { e.preventDefault(); if (escArmed) disarmEsc(); setQuote(undefined); return; }
              if (e.key === "Escape" && multiBusy) { showMultiBusyHint(); return; }
              if (e.key === "Escape" && canStop) {
                if (e.repeat) return;
                if (escArmed) { e.preventDefault(); disarmEsc(); onStopTurn(); return; }
                setEscArmedKey(stopTarget.key);
                clearTimeout(escTimer.current);
                escTimer.current = setTimeout(() => setEscArmedKey(undefined), ESC_STOP_MS);
                return;
              }
              if (escArmed) disarmEsc();
              if (live && activeEntry && e.key === "Tab") {
                e.preventDefault();
                if (slashMid || "agent" in activeEntry) { pickEntry(activeEntry); return; }
                const el = e.currentTarget;
                const tail = slashPick(el.value, slashText, "").trimStart();
                el.value = `${activeEntry.command} ${tail}`;
                el.selectionStart = el.selectionEnd = activeEntry.command.length + 1;
                onComposerInput(el);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // A held Enter that just completed a name mid-text must not also send.
                if (e.repeat) return;
                // A habitual `/bean` no skill owns is a hint (submit), not a pick of a fuzzy-matched skill;
                // an `@agent` already typed in full sends (a bare one switches), a partial one completes.
                // In full = the name ends there: `@claude` typed in front of a draft completes (a space goes in), never sends.
                const el = e.currentTarget;
                const typedInFull = !!activeEntry && "agent" in activeEntry && activeEntry.command === slashText.toLowerCase().replace(/^＠/, "@")
                  && /^(\s|$)/.test(el.value.slice(el.selectionStart));
                if (live && activeEntry && !typedInFull && (slashMid || "agent" in activeEntry || !legacyAgentSlash(e.currentTarget.value, mode, { skills }))) pickEntry(activeEntry);
                else submit();
              }
            }}
          />
          <div class="bean-chat-composer-bar">
            <AgentPill
              disabled={busy}
              mode={mode}
              liveAgents={liveAgents}
              projects={projects}
              agentProject={agentProject}
              runModels={runModels}
              model={chipModel}
              effort={chipEffort}
              live={live}
              projectLocked={projectLocked}
              onPickAgent={onPickAgent}
              onPickProject={onPickProject}
              onPickModel={onPickModel}
              onPickEffort={onPickEffort}
              beanEfforts={beanEfforts}
              beanName={beanName}
            />
            <button
              type="button"
              class="bean-save-notes"
              title={`Ask ${beanName} to draft a note from this conversation`}
              disabled={busy || !items.some((it) => it.kind === "reply")}
              onClick={onSaveToNotes}
            >Save to notes</button>
            <button type="button" class="bean-send" aria-label="Send" disabled={(busy && !canQueue && !liveOnly(route)) || offline || locked || imageReadsInFlight > 0 || preparing} onClick={submit}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
            </button>
          </div>
        </div>
      </div>
      )}
      {pty ? <TerminalPane
        mountId={mountId}
        open={terminalOpen}
        projectPath={mode === "bean" ? terminalProject ?? "" : agentProject}
        projects={projects}
        onOpenChange={onTerminalOpen}
        onShells={onShells}
        onStarting={onShellStarting}
        shortcutRef={terminalShortcut}
      /> : null}
      {preview ? <ImagePreview image={preview} onClose={() => setPreview(null)} /> : null}
      {filePreview ? <FilePreview raw={filePreview} mountId={mountId} onSelectFile={setFilePreview} onClose={() => setFilePreview(null)} /> : null}
    </div>
  );
}
