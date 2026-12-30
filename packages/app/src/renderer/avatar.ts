import { createOrb } from "./orb.js";
import { createTaskBubbles, liveBadgeAgent } from "./task-bubbles.js";
import { h, render } from "preact";
import { AgentAvatar } from "./shared/AgentAvatar.js";
import { supportNow } from "./shared/capabilities.js";
import { isNoCore, type AvatarMode, type ComponentKind, type CoreStatus, type DroppedImage } from "../channels.js";
import { docFileGuard, hasFolder, imageFileGuard, isDocument, readImageFile } from "./shared/chat-types.js";
import { createDragPreparationGate } from "../drag-preparation.js";
import { createDragWatchdog } from "../drag-watchdog.js";
import { AVATAR_SIZE } from "../avatar-menu.js";
import { computeStackPositions, nearestPetalIndex, pointInRect, type Point } from "../petal-geometry.js";
import type { Project, Skill } from "@bean/core";
import { bestProjectForSkill } from "@bean/core/project-select";

// Quick-actions and drag skills share a scrolling tile stack. Main places its viewport
// above or below the capsule according to available display space.
const TILE_STEP = 60;
const tilePositions = (count: number): Point[] => computeStackPositions(count, 0, 30, TILE_STEP);

// Peaceful, muted per-tile icon colors — the only splash of color; tile surfaces stay amber.
const TILE_COLORS = ["#7FA88B", "#7C9CC4", "#C9976B", "#B58BB0", "#C7A24E", "#6FA8A0"];
const DOT = '<span class="bean-petal-dot"></span>';
const MOON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
const ICONS: Record<string, string> = {
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  skills: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l1.7 6.3L20 10l-6.3 1.7L12 18l-1.7-6.3L4 10l6.3-1.7z"/></svg>',
  projects: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/></svg>',
  notes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  routines: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v5h-5"/><path d="M12 7v5l3 3"/></svg>',
  dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 4-6"/></svg>',
};
const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const quickActions = (beanName: string): { kind: ComponentKind; name: string; desc: string }[] => [
  { kind: "chat", name: "Chat", desc: `Ask ${escapeHtml(beanName)} anything` },
  { kind: "skills", name: "Skills", desc: "Manage skills" },
  { kind: "projects", name: "Projects", desc: "Your projects" },
  { kind: "notes", name: "Notes", desc: "Saved talks & ideas" },
  { kind: "routines", name: "Sprouts", desc: "Agents that run on their own" },
  { kind: "dashboard", name: "Dashboard", desc: "What needs you, and what's moving" },
];
const color = (i: number): string => TILE_COLORS[i % TILE_COLORS.length]!;

// Shared tile markup: icon chip (left) + name/desc (right), plus an optional badge.
const tileInner = (icon: string, name: string, desc: string, tileColor: string, badge = ""): string => `
  <span class="bean-petal-icon" style="color:${tileColor}">${icon}</span>
  <span class="bean-petal-body">
    <span class="bean-petal-head"><span class="bean-petal-name">${name}</span>${badge}</span>
    <span class="bean-petal-desc">${desc}</span>
  </span>`;


// The window is reused for the avatar's whole lifetime now — it never navigates
// to another page — so this fixed size only needs to be set once.
window.resizeTo(120, 120);

// The window body is the drag region (so you can move the avatar around).
// The #bean element is explicitly NO-drag: a `-webkit-app-region: drag` element
// is treated by macOS as an OS window-move handle and swallows mouse events, so
// the dblclick/drop listeners must live on a no-drag element to fire at all.
(document.body.style as unknown as { webkitAppRegion: string }).webkitAppRegion = "drag";

const el = document.getElementById("bean");
const orbSlot = document.getElementById("bean-orb");
const hint = document.querySelector<HTMLElement>(".bean-box-hint");
const menu = document.getElementById("bean-menu");
const bloom = document.getElementById("bean-drag-bloom");
const bubbles = document.getElementById("bean-bubbles");

if (el && orbSlot && hint && bloom && bubbles) {
  (el.style as unknown as { webkitAppRegion: string }).webkitAppRegion = "no-drag";
  if (menu) menu.inert = true;

  const orb = createOrb(orbSlot, { size: 48 });
  orb.setState("listening");
  // The running desktop agent's mascot, in the orb's corner. Lives in the orb slot, not the
  // bubble stack, so it stays visible in menu/drag modes.
  const badge = document.createElement("span");
  badge.className = "bean-orb-badge";
  badge.hidden = true;
  orbSlot.append(badge);
  let badgeAgent: string | undefined;

  // The HTML supplies a visible fallback even if theme IPC fails.
  void window.bean.getTheme().then((t) => {
    if (t === "hearth" || t === "graphite") document.documentElement.dataset.theme = t;
  }).catch((err: unknown) => console.warn("Bean: using fallback theme", err));
  window.bean.onThemeChanged((t) => { document.documentElement.dataset.theme = t; });

  // No core attached (#810): a click opens Add a core instead of the quick actions (every tile needs a
  // core), and a drag gets no tiles — the drop lands on the bean, whose chat drop main sends there too.
  let noCore = false;
  window.bean.handshake().catch((err: unknown) => { noCore = isNoCore(err); });

  // A remote core (#811): its host on the box title and tooltip, and a dot on the orb (dim while the
  // shell is reconnecting or was taken over).
  const title = el.querySelector<HTMLElement>(".bean-box-title");
  const hostDot = document.createElement("span");
  hostDot.className = "bean-orb-host";
  hostDot.hidden = true;
  orbSlot.append(hostDot);
  // The owner's away mode (#906), one pill per surface in the orb's top-right corner: a moon and
  // the surface's initial, so Discord and Teams read apart at a glance; the full names are on the tooltip.
  const awayPills = document.createElement("span");
  awayPills.className = "bean-orb-away";
  awayPills.hidden = true;
  orbSlot.append(awayPills);
  let personaName = "Bean";
  let personaSeq = 0;
  let coreHost: string | undefined;
  let coreTitle = "Bean";
  /** Why a remote core isn't usable because of another machine (#1379) — passive: tooltip only. */
  let coreNote = "";
  let awayTitle = "";
  const setTitle = (): void => { el.title = coreTitle + awayTitle; };
  const renderIdentity = (): void => {
    if (title) title.textContent = coreHost ? `${personaName} · ${coreHost}` : personaName;
    coreTitle = (coreHost ? `${personaName} on ${coreHost}` : personaName) + coreNote;
    setTitle();
  };
  const applyPersonaName = (raw: unknown): void => {
    const next = typeof raw === "string" && raw.trim() ? raw.trim() : "Bean";
    if (next === personaName) return;
    personaName = next;
    renderIdentity();
    if (mode === "menu") renderMenu();
  };
  const refreshPersonaName = (): void => {
    if (noCore) return;
    const mine = ++personaSeq;
    window.bean.getPersona().then((p) => { if (mine === personaSeq) applyPersonaName(p?.name); }, () => {});
  };
  window.bean.onPersonaChanged?.((next) => { ++personaSeq; applyPersonaName(next); });
  window.addEventListener("focus", refreshPersonaName);
  window.bean.onAwayChanged((bots) => {
    awayPills.hidden = bots.length === 0;
    awayPills.innerHTML = bots.map((b) =>
      `<span class="bean-orb-away-pill">${MOON}${b === "teams" ? "T" : "D"}</span>`).join("");
    awayTitle = bots.length ? ` · away on ${bots.map((b) => (b === "teams" ? "Teams" : "Discord")).join(" and ")}` : "";
    setTitle();
  });
  const showCore = (s: CoreStatus): void => {
    coreHost = s.kind === "remote" ? s.host : undefined;
    coreNote = s.kind !== "remote" ? "" : s.state === "busy" ? " — another machine is using this core"
      : s.state === "revoked" ? " — taken over by another machine" : "";
    renderIdentity();
    hostDot.hidden = !coreHost;
    hostDot.classList.toggle("bean-orb-host--off", s.kind === "remote" && s.state !== "attached");
    if (s.kind === "local" || (s.kind === "remote" && s.state === "attached")) refreshPersonaName();
  };
  window.bean.onCoreStatus(showCore);
  window.bean.coreStatus().then(showCore, () => {});
  supportNow("listNotes"); // starts capability discovery now, so the first menu already knows (#1533)

  // Avatar mode: "normal" (collapsed bean) | "hover" (proximity box, no tiles) | "menu"
  // (quick-action tiles) | "drag" (skill/quick-action tiles).
  // Drives the window's grown size via the main process (see avatar-menu.ts).
  let mode: AvatarMode = "normal";
  let resetVersion = 0;
  const dragPreparation = createDragPreparationGate();
  const setMode = (next: AvatarMode): void => {
    mode = next;
    // Menu/drag tiles own the space around the bean; hide the bubbles in place before the window
    // grows, and wait for main's layout reply before unhiding so they never flash on the wrong side.
    if (next === "menu" || next === "drag") bubbles.classList.add("bean-bubbles--hidden");
    if (next === "hover" || next === "menu") refreshPersonaName();
    window.bean.setAvatarMode(next);
  };

  // Running delegates/routines float above the bean (design 2a). Main sizes the window to the
  // stack's height and replies with the bean's position via onAvatarDragLayout (placeBubbles).
  const taskBubbles = createTaskBubbles(
    bubbles, (h) => window.bean.setAvatarStatusHeight(h), (id) => window.bean.dismissTask(id),
    () => void window.bean.openComponent("persona"),
    (target) => void window.bean.openComponent("dashboard", target),
    (mountId, chatId) => window.bean.openChatMount(mountId, chatId),
    (routine, run) => void window.bean.routineStop(routine, run),
    () => window.bean.openChatHome(),
    (s) => window.bean.openChatSynced(s.surface, s.conversationId),
  );
  // When the last job ends the orb rests in "done" for a beat before going back to listening.
  let wasRunning = false;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  window.bean.onTaskStatus((jobs) => {
    taskBubbles.update(jobs);
    const agent = liveBadgeAgent(jobs);
    if (agent !== badgeAgent) {
      badgeAgent = agent;
      badge.hidden = !agent;
      render(agent ? h(AgentAvatar, { agent, size: 16 }) : null, badge);
    }
    const running = taskBubbles.running();
    if (running) {
      clearTimeout(doneTimer);
      orb.setState("working");
    } else if (wasRunning) {
      orb.setState("done");
      doneTimer = setTimeout(() => orb.setState("listening"), 2000);
    }
    wasRunning = running;
  });
  // Bubbles right-align with the bean (272px wide, right edge 32px past its center — the tail at
  // right:22 then points at it) and end 36px from its center, where the hover capsule begins.
  // Near the top of the screen main flips them below the bean (bubblesBelow).
  // Where the bean sits in the window (main reports it with every layout); starts at the idle center.
  const beanAt = { x: AVATAR_SIZE.width / 2, y: AVATAR_SIZE.height / 2 };
  // Remember the last status-bubble side and scroll cap so menu/drag replies (which omit
  // bubblesBelow) re-pin the fading stack to the new bean coordinate without flipping its side.
  let lastBubblesBelow = false;
  let lastStackMax: number | undefined;
  const placeBubbles = (x: number, y: number, below = false, stackMax?: number): void => {
    bubbles.classList.toggle("bean-bubbles--below", below);
    taskBubbles.setLayout(below, stackMax);
    // Near the left screen edge the clamped window leaves the bean < 240px from its left side:
    // keep the bubble inside the window and slide the tail over to stay under the bean.
    const left = Math.max(4, x + 32 - 272);
    bubbles.style.left = `${left}px`;
    bubbles.style.setProperty("--bean-tail-right", `${272 - (x - left) - 6}px`);
    bubbles.style.top = below ? `${y + 36}px` : "auto";
    bubbles.style.bottom = below ? "auto" : `calc(100% - ${y - 36}px)`;
  };

  // ── The expanding box ────────────────────────────────────────────────────
  // The bean box is right-anchored so it grows leftward/downward while the bean itself stays put.
  // padding-right is 0 (see avatar-box.css), so the bean's distance from the box's right edge is
  // a constant `RIGHT_INSET` (1px border + 24px half-orb) — position by that and it never drifts.
  // Translate from the capsule's right edge rather than reading an asynchronously resized
  // window's width. This also works when a small display limits the panel dimensions.
  const RIGHT_INSET = 25;
  const positionBox = (x: number, y: number, tilesAbove = false): void => {
    el.style.position = "absolute";
    el.style.left = `${x + RIGHT_INSET}px`;
    el.style.right = "auto";
    el.style.top = `${y}px`;
    document.documentElement.style.setProperty("--bean-box-right", `${x + RIGHT_INSET}px`);
    document.documentElement.classList.toggle("bean-tiles-above", tilesAbove);
    document.documentElement.style.setProperty("--bean-tiles-top", tilesAbove ? "8px" : `${y + 64}px`);
    document.documentElement.style.setProperty("--bean-tiles-bottom", tilesAbove ? `calc(100% - ${y - 64}px)` : "8px");
    el.style.transform = "translate(-100%, -50%)";
  };
  // The box is always absolutely pinned by its right edge. Main preserves the idle anchor
  // for collapse and only shifts the expanded capsule when an edge would clip it.
  // Start it pinned at the idle window's center.
  const pinIdle = (): void => positionBox(AVATAR_SIZE.width / 2, AVATAR_SIZE.height / 2);
  pinIdle();
  const setHint = (text: string): void => { hint.textContent = text; };
  const expandBox = (hintText: string): void => {
    el.classList.add("bean-box--expanded");
    setHint(hintText);
  };
  const collapseBox = (): void => {
    el.classList.remove("bean-box--expanded", "bean-box--hovering");
  };
  const setBoxHovering = (on: boolean): void => {
    el.classList.toggle("bean-box--hovering", on);
    orb.setLit(on);
  };

  // Smooth return to the collapsed bean: shrink the box in place first (the window is still grown,
  // so there's room), then shrink the window only once the box is small. Main replies with the
  // idle bean position (onAvatarDragLayout "normal") to re-pin — the bean never moves or flashes.
  let collapseTimer: number | undefined;
  const cancelCollapse = (): void => {
    if (collapseTimer !== undefined) { clearTimeout(collapseTimer); collapseTimer = undefined; }
  };
  const collapse = (): void => {
    cancelCollapse();
    dragWatchdog.disarm();
    if (menu) menu.inert = true;
    menu?.classList.remove("bean-menu--open");
    bloom.classList.remove("bean-drag-bloom--open");
    setHover(undefined);
    collapseBox();
    collapseTimer = window.setTimeout(() => { collapseTimer = undefined; setMode("normal"); }, 300);
  };

  // Backstop for a drag that ends without the bloom seeing drop/dragleave (this window is known
  // to drop terminal events — see drag-watchdog.ts): drag events stop arriving, the watchdog
  // goes silent, and we collapse instead of wedging in "drag" mode forever.
  const dragWatchdog = createDragWatchdog(() => {
    if (mode === "drag") collapse();
  });

  // ── Proximity: cursor nears the bean / leaves the (transparent) avatar window ───────
  // Idle and hover share one window (main), wider than the proximity zone: hover starts within a
  // 120px square around the bean, never over the bubble stack (reaching for a bubble isn't reaching
  // for the bean), and ends when the pointer leaves the window — the hysteresis that keeps the
  // boundary from flickering. A short guard after enter ignores a stray leave.
  let hoverEnterAt = 0;
  const nearBean = (e: MouseEvent): boolean => {
    if (Math.abs(e.clientX - beanAt.x) > AVATAR_SIZE.width / 2 || Math.abs(e.clientY - beanAt.y) > AVATAR_SIZE.height / 2) return false;
    const r = bubbles.getBoundingClientRect();
    if (r.height === 0) return true;
    return bubbles.classList.contains("bean-bubbles--below") ? e.clientY < r.top : e.clientY > r.bottom;
  };
  const enterHover = (e: MouseEvent): void => {
    if (mode !== "normal" || !nearBean(e)) return;
    hoverEnterAt = Date.now();
    setMode("hover");
  };
  document.documentElement.addEventListener("mouseenter", (e) => {
    if (mode === "hover") { cancelCollapse(); expandBox("drop anything..."); return; } // re-grab mid-collapse
    enterHover(e);
  });
  document.documentElement.addEventListener("mousemove", enterHover);
  document.documentElement.addEventListener("mouseleave", () => {
    if (mode !== "hover") return;
    if (Date.now() - hoverEnterAt < 150) return;
    collapse();
  });

  // Bubble menu: picking a tile opens that component and closes the menu; clicking outside it or
  // pressing Escape also closes it. Tiles are rendered collapsed then flipped open next frame (in
  // onAvatarDragLayout) so the slide-in actually plays.
  const setMenuOpen = (open: boolean): void => {
    if (open && noCore) { void window.bean.openComponent("cores"); return; }
    if (open) {
      cancelCollapse();
      setMode("menu");
      return;
    }
    collapse();
  };

  window.bean.onAvatarFoldMenu(() => {
    if (mode === "menu") setMenuOpen(false);
    // Backstop for a dropped mouseleave (main polls the cursor while hovering). Guard on the timer
    // so a repeat poll can't restart — and thus never finish — an already-running collapse.
    else if (mode === "hover" && collapseTimer === undefined) collapse();
  });

  const renderMenu = (): void => {
    if (!menu) return;
    const actions = quickActions(personaName);
    const positions = tilePositions(actions.length);
    menu.innerHTML = `<div class="bean-tile-scroll"><div class="bean-tile-stack" style="height:${actions.length * TILE_STEP}px">` + actions.map((a, i) => {
      const p = positions[i]!;
      return `
      <button type="button" class="bean-petal bean-petal--menu" data-kind="${a.kind}" style="left:50%;top:${p.y}px;--i:${Math.min(i, 7)}">
        ${tileInner(ICONS[a.kind] ?? "", a.name, a.desc, color(i))}
      </button>`;
    }).join("") + "</div></div>";
    // Notes tile badge: total saved note count. Patched in async after the menu paints. Only where the
    // core runs listNotes (#1533): not yet known, or a remote core without it, shows no badge.
    if (supportNow("listNotes") === "yes") {
      window.bean.listNotes().then((notes) => {
        const tile = menu.querySelector('.bean-petal--menu[data-kind="notes"]');
        if (notes.length > 0 && tile) tile.insertAdjacentHTML("beforeend", `<span class="bean-petal-badge bean-petal-badge--end">${notes.length}</span>`);
      }, () => {});
    }
    // Dashboard tile badge: how much waits for the owner.
    if (supportNow("workList") === "yes") {
      window.bean.workList({ section: "waiting" }).then(({ waiting }) => {
        const n = waiting.reduce((sum, w) => sum + w.count, 0);
        const tile = menu.querySelector('.bean-petal--menu[data-kind="dashboard"]');
        if (n > 0 && tile) tile.insertAdjacentHTML("beforeend", `<span class="bean-petal-badge bean-petal-badge--end">${n}</span>`);
      }, () => {});
    }
    // Sprouts tile badge: every sprout but archived ones — on-demand sprouts are off yet still in
    // use. Archived is the core's call (core time), as in the Sprouts panel. States carry run
    // history and can fail (a remote frame cap): then count archived ones too rather than nothing.
    const statesP = window.bean.routinesState().catch(() => undefined);
    void Promise.all([window.bean.routinesList(), statesP]).then(([routines, states]) => {
      const live = routines.filter((r) => !states?.[r.name]?.ended?.archived).length;
      const tile = menu.querySelector('.bean-petal--menu[data-kind="routines"]');
      if (live > 0 && tile) tile.insertAdjacentHTML("beforeend", `<span class="bean-petal-badge bean-petal-badge--end">${live}</span>`);
    }, () => {}); // offline or refused: no badge
  };

  menu?.addEventListener("click", (e) => {
    if (mode !== "menu" || !menu.classList.contains("bean-menu--open")) return;
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".bean-petal--menu");
    if (!btn) return;
    void window.bean.openComponent(btn.dataset.kind as ComponentKind);
    setMenuOpen(false);
  });

  window.addEventListener("click", (e) => {
    // Escape hatch: real clicks can't happen mid-drag (the mouse is held by the drag session),
    // so a click while still in "drag" mode means the mode is wedged — collapse it.
    if (mode === "drag") { collapse(); return; }
    if (mode !== "menu") return;
    const target = e.target as HTMLElement;
    // el.contains, not ===: the box holds nested orb/text nodes, so a click on the bean body
    // never targets `el` itself, only a descendant of it.
    if (el.contains(target) || target.closest(".bean-petal--menu")) return;
    setMenuOpen(false);
  });

  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (mode === "menu") setMenuOpen(false);
    else if (mode === "drag") collapse();
  });

  // Drag a URL onto Bean: dragenter opens a downward stack of tiles below the (temporarily grown)
  // window; dragover tracks the cursor and highlights the nearest tile; drop commits to whichever
  // was last highlighted. With skills configured the tiles are skills (drop routes the URL through
  // that skill); with none, they fall back to the quick actions so a drag ALWAYS does something.
  // The bloom container itself — not the individual tiles — is the real, window-sized, no-drag drop
  // target (tiles are pointer-events:none and hit-tested by math): the avatar body is a
  // -webkit-app-region:drag OS window-move region that swallows mouse-driven events on anything
  // that isn't a real, properly-sized no-drag element (see .memory/safety-window-behavior.md).
  // The orb's center within the grown window is provided by the main process per drag (see
  // dragBloomLayout); it also selects an upward panel near the screen bottom.
  let skills: Skill[] = [];
  let projects: Project[] = [];
  let petalPositions: Point[] = [];
  let hoverIndex: number | undefined;
  let boxHovered = false;

  // The tiles shown while dragging, with the action each performs on drop of a URL.
  interface DragTile { icon: string; name: string; desc: string; badge: string; run: (url: string) => void; }
  let dragTiles: DragTile[] = [];

  // A dropped file/folder (Finder) populates dataTransfer.files, not text/uri-list — check it
  // first. A dropped URL (browser) populates text/uri-list/text/plain instead and has no files.
  const dataUrl = (e: DragEvent): string | undefined => {
    const file = e.dataTransfer?.files?.[0];
    if (file) return window.bean.getPathForFile(file);
    return e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || undefined;
  };

  // A drop that goes to chat (no tile chosen). Image files attach there exactly as a drop on the
  // composer does, as do PDFs and text files; anything else is the path/URL as text. Files are taken now — dataTransfer
  // empties once the event returns — and only attachable ones are read.
  const dropToChat = (e: DragEvent, url: string): void => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length === 0 || hasFolder(e.dataTransfer) || !files.every((f) => f.type.startsWith("image/") || isDocument(f.type, f.name))) { void window.bean.openComponent("chat", url); return; }
    // Counts only accepted files, as the composer does: a rejected GIF doesn't use up a slot.
    let accepted = 0;
    const docs = files.filter((f) => isDocument(f.type, f.name)).length;
    const toDropped = async (f: File): Promise<DroppedImage> => {
      const img: DroppedImage = { path: window.bean.getPathForFile(f), mimeType: f.type, size: f.size };
      if (isDocument(f.type, f.name)) {
        // The chat says why an unreadable one was refused (and inserts its path in agent mode).
        if (docFileGuard(f.name, f.size, docs)) return img;
        return readImageFile(f).then(({ attachment }) => ({ ...img, data: attachment.data }), () => img);
      }
      if (imageFileGuard(f.type, f.size, accepted)) return img;
      accepted += 1;
      return readImageFile(f).then(({ attachment }) => ({ ...img, data: attachment.data }), () => img);
    };
    void Promise.all(files.map(toDropped)).then((images) => window.bean.openComponent("chat", images));
  };

  const buildDragTiles = (): void => {
    // Two flags keep a skill out of the bloom: `enabled: false` (off everywhere) and
    // `quick-launch: false` (this surface only — the chat agent and chatops still see it).
    const active = skills.filter((s) => s.enabled !== false && s.quickLaunch !== false);
    if (active.length > 0) {
      // A skill some project links — the project a drop on that tile resolves to.
      const suggested = active.find((s) => bestProjectForSkill(s.name, projects))?.name
        ?? active[0]?.name;
      dragTiles = active.map((s) => ({
        icon: DOT,
        name: s.name,
        desc: s.description,
        badge: s.name === suggested ? '<span class="bean-petal-badge">best</span>' : "",
        // A new chat with `/skill:<slug> <url> ` in the composer — the `/` flow runs it from there.
        run: (url: string) => void window.bean.openComponent("chat", { kind: "skill", skill: s.name, param: url }),
      }));
    } else {
      // No skills configured — fall back to the quick actions so dragging still lands somewhere.
      dragTiles = quickActions(personaName).map((a) => ({
        icon: ICONS[a.kind] ?? "",
        name: a.name,
        desc: a.desc,
        badge: "",
        run: (url: string) => void window.bean.openComponent(a.kind, url),
      }));
    }
  };

  const renderPetals = (): void => {
    petalPositions = tilePositions(dragTiles.length);
    bloom.innerHTML = `<div class="bean-tile-scroll"><div class="bean-tile-stack" style="height:${dragTiles.length * TILE_STEP}px">` + dragTiles.map((t, i) => {
      const p = petalPositions[i]!;
      return `
      <div class="bean-petal${t.badge ? " bean-petal--suggested" : ""}" data-index="${i}" style="left:50%;top:${p.y}px;--i:${Math.min(i, 7)}">
        ${tileInner(t.icon, t.name, t.desc, color(i), t.badge)}
      </div>`;
    }).join("") + "</div></div>";
  };

  // Pin the box + place the tiles once the main process reports where the bean landed in the grown
  // window. Tiles are created collapsed, then flipped open next frame so the slide-in plays.
  window.bean.onAvatarDragLayout((p) => {
    beanAt.x = p.x;
    beanAt.y = p.y;
    if (p.bubblesBelow !== undefined) {
      lastBubblesBelow = p.bubblesBelow;
      lastStackMax = p.stackMax;
      placeBubbles(p.x, p.y, p.bubblesBelow, p.stackMax);
      if (mode === "normal" || mode === "hover") bubbles.classList.remove("bean-bubbles--hidden");
    } else if (mode === "menu" || mode === "drag") {
      // Re-pin to the new bean point while keeping the last side/maxHeight so a fading above-bean
      // stack doesn't slide down over the petals and a below-bean stack doesn't flip above them.
      placeBubbles(p.x, p.y, lastBubblesBelow, lastStackMax);
    } else if (!bubbles.querySelector(".bean-bubble")) {
      // No bubbles remain: clear any old below-bean state/maxHeight before the next job arrives.
      lastBubblesBelow = false;
      lastStackMax = undefined;
      placeBubbles(p.x, p.y, false, undefined);
      bubbles.classList.remove("bean-bubbles--hidden");
    }
    if (mode === "normal") { positionBox(p.x, p.y, p.tilesAbove); return; } // re-pin the collapsed box after a resize
    // A reply to the open that arrives mid-collapse (double-click: open then close within the
    // reply's round trip) must not re-open the menu/bloom — the timer then leaves it stuck open.
    // A re-grab cancels the collapse before re-expanding, so it never lands here.
    if (collapseTimer !== undefined) { positionBox(p.x, p.y, p.tilesAbove); return; }
    if (mode === "hover") {
      positionBox(p.x, p.y, p.tilesAbove);
      expandBox("drop anything...");
      return;
    }
    if (mode === "menu") {
      positionBox(p.x, p.y, p.tilesAbove);
      expandBox("quick actions");
      renderMenu();
      requestAnimationFrame(() => {
        if (mode !== "menu" || collapseTimer !== undefined) return;
        if (menu) menu.inert = false;
        menu?.classList.add("bean-menu--open");
      });
      return;
    }
    if (mode !== "drag") return;
    positionBox(p.x, p.y, p.tilesAbove);
    expandBox("drop anything...");
    renderPetals();
    requestAnimationFrame(() => {
      if (mode !== "drag" || collapseTimer !== undefined) return;
      bloom.classList.add("bean-drag-bloom--open");
    });
  });
  // Take the idle strip now, so the first hover doesn't resize the window either.
  setMode("normal");

  const setHover = (index: number | undefined, overBox = false): void => {
    if (hoverIndex === index && boxHovered === overBox) return;
    hoverIndex = index;
    boxHovered = overBox;
    const on = index !== undefined || overBox;
    setBoxHovering(on); // bean brightens + box glows while a tile OR the box itself is targeted
    setHint(overBox ? "drop to chat" : on ? "release to drop" : "drop anything...");
    bloom.querySelectorAll<HTMLElement>(".bean-petal").forEach((node) =>
      node.classList.toggle("bean-petal--active", Number(node.dataset.index) === index));
  };

  const closeBloom = (): void => {
    if (mode === "drag") collapse();
  };

  el.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragWatchdog.arm();
    if (mode === "drag") {
      // Re-entry while a dragleave-triggered collapse is pending (mode flips back to "normal"
      // only after collapse()'s 300ms timer): cancel it and restore the bloom. Without this the
      // window shrinks out from under the still-held drag, and the eventual drop can land
      // outside the resized window — leaving the avatar wedged in drag mode (the freeze bug).
      cancelCollapse();
      expandBox("drop anything...");
      bloom.classList.add("bean-drag-bloom--open");
      return;
    }
    if (mode !== "normal" && mode !== "hover") return;
    if (noCore) return;
    if (!dragPreparation.begin()) return;
    cancelCollapse();
    const version = resetVersion;
    void (async () => {
      try {
        [skills, projects] = await Promise.all([window.bean.listSkills(), window.bean.listProjects().catch(() => [])]);
        if (version !== resetVersion) return;
        buildDragTiles();
        // Grow into drag mode; the main process replies with the bean's anchored position
        // (onAvatarDragLayout above), which is when we actually place the box and open the bloom.
        setMode("drag");
      } catch {
        // Offline or refused: no tiles, so no drag mode (#1533).
      } finally {
        dragPreparation.end();
      }
    })();
  });

  const dropIndex = (e: DragEvent): number | undefined => {
    if (pointInRect(e.clientX, e.clientY, el.getBoundingClientRect())) return undefined;
    const list = bloom.querySelector<HTMLElement>(".bean-tile-scroll");
    if (!list) return undefined;
    const rect = list.getBoundingClientRect();
    if (!pointInRect(e.clientX, e.clientY, rect)) return undefined;
    // The stack's own top already folds in scrollTop and the bottom-hugging offset (tiles above).
    const stack = list.querySelector<HTMLElement>(".bean-tile-stack")?.getBoundingClientRect() ?? rect;
    return nearestPetalIndex(e.clientX - rect.left - list.clientWidth / 2,
      e.clientY - stack.top, petalPositions, 130);
  };

  let lastAutoScroll = 0;
  bloom.addEventListener("dragover", (e) => {
    e.preventDefault();
    dragWatchdog.arm();
    // The box itself always wins over petal-proximity snapping: without this, a drop meant for
    // the box (not any specific skill) could still land within nearestPetalIndex's maxDist of
    // the first petal — implicitly running a skill nobody chose. See el.getBoundingClientRect(),
    // not bloom's, since the box is the thing the user is actually dropping onto.
    if (pointInRect(e.clientX, e.clientY, el.getBoundingClientRect())) { setHover(undefined, true); return; }
    const list = bloom.querySelector<HTMLElement>(".bean-tile-scroll");
    if (list) {
      const rect = list.getBoundingClientRect();
      // Repeated native dragover events allow reaching long lists without dropping the URL.
      if (pointInRect(e.clientX, e.clientY, rect) && e.timeStamp - lastAutoScroll >= 100) {
        lastAutoScroll = e.timeStamp;
        if (e.clientY > rect.bottom - 32) list.scrollTop += 24;
        else if (e.clientY < rect.top + 32) list.scrollTop -= 24;
      }
    }
    setHover(dropIndex(e));
  });

  bloom.addEventListener("dragleave", (e) => {
    // Close only when the cursor genuinely leaves the bloom's rect. `e.target === bloom` alone is
    // too eager for the tall vertical stack — spurious dragleaves fire while moving between the box
    // and the tiles, which would collapse the bloom mid-drag. A point-in-rect test is robust to that.
    const r = bloom.getBoundingClientRect();
    if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) closeBloom();
  });

  bloom.addEventListener("drop", (e) => {
    e.preventDefault();
    const url = dataUrl(e);
    const index = dropIndex(e);
    const chosen = index !== undefined ? dragTiles[index] : undefined;
    closeBloom();
    if (url && chosen) chosen.run(url);
    else if (url) dropToChat(e, url); // no tile chosen — plain fallback
  });

  // Fallback path: a drop that lands on the bean before the bloom's own handler catches it.
  // While a collapse is pending the bloom is pointer-events:none, so dragovers land here —
  // keep feeding the watchdog so it only fires on genuine drag-event silence.
  el.addEventListener("dragover", (e) => { e.preventDefault(); dragWatchdog.arm(); });
  el.addEventListener("drop", (e) => {
    if (mode === "drag") return; // the document-level backstop below handles a mid-collapse drop
    e.preventDefault();
    const url = dataUrl(e);
    if (url) dropToChat(e, url);
  });

  // Guard 4 (see .memory/safety-drag-mode-needs-watchdog.md): while a collapse is pending the
  // bloom is pointer-events:none, so over the tile column — away from the box — drag events
  // retarget to the window body, where nothing cancels the collapse, re-arms the watchdog, or
  // preventDefaults the dragover. The drag dies silently and the eventual drop is refused (or
  // lands outside the shrunk window), which is exactly the "dropped a URL on a skill tile and
  // nothing happened" bug. Catch drag events at the document: any dragover anywhere in the
  // window keeps drag mode alive, and a drop that still slips through is resolved with the
  // same box-wins-then-nearest-tile hit test the bloom uses.
  document.addEventListener("dragover", (e) => {
    if (mode !== "drag") return;
    e.preventDefault();
    dragWatchdog.arm();
    if (collapseTimer === undefined) return; // bloom is alive — its own handlers manage hover state
    cancelCollapse();
    expandBox("drop anything...");
    bloom.classList.add("bean-drag-bloom--open");
  });
  document.addEventListener("drop", (e) => {
    if (e.defaultPrevented || mode !== "drag") return; // bloom/el already handled it
    e.preventDefault();
    const url = dataUrl(e);
    const index = dropIndex(e);
    const chosen = index !== undefined ? dragTiles[index] : undefined;
    closeBloom();
    if (url && chosen) chosen.run(url);
    else if (url) dropToChat(e, url);
  });

  // #bean is no-drag (see comment above), so dragging the visible body itself is done manually:
  // track mouse deltas and move the OS window via IPC instead of CSS drag. A plain left click
  // (mousedown+mouseup with no real movement) toggles the quick-actions menu — CLICK_THRESHOLD
  // tells the two apart. Both work whether the bean is collapsed (normal) or the hover box is up.
  const CLICK_THRESHOLD = 4;
  let dragging = false;
  let moved = false;
  let downX = 0, downY = 0;
  let lastX = 0, lastY = 0;
  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    downX = lastX = e.screenX;
    downY = lastY = e.screenY;
  });
  // Double-click opens the main conversation (#1001), or a tucked chat window as it was (main decides,
  // like the Chat tile); its two clicks just toggled the menu open and shut.
  el.addEventListener("dblclick", (e) => {
    if (e.button !== 0) return;
    setMenuOpen(false);
    void window.bean.openComponent("chat");
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    if (!moved && (Math.abs(e.screenX - downX) > CLICK_THRESHOLD || Math.abs(e.screenY - downY) > CLICK_THRESHOLD)) {
      moved = true;
      // Real move started (not just a click) — show the grabbing hand only now.
      if (mode === "normal" || mode === "hover") document.documentElement.classList.add("bean-moving");
    }
    if (mode === "normal" || mode === "hover") window.bean.moveWindowBy(e.screenX - lastX, e.screenY - lastY);
    lastX = e.screenX;
    lastY = e.screenY;
  });
  window.bean.onAvatarReset(() => {
    resetVersion++;
    cancelCollapse();
    dragWatchdog.disarm();
    mode = "normal";
    bubbles.classList.remove("bean-bubbles--hidden");
    dragging = false;
    moved = false;
    document.documentElement.classList.remove("bean-moving");
    if (menu) menu.inert = true;
    menu?.classList.remove("bean-menu--open");
    bloom.classList.remove("bean-drag-bloom--open");
    setHover(undefined);
    collapseBox();
  });
  window.addEventListener("blur", () => {
    dragging = false;
    document.documentElement.classList.remove("bean-moving");
  });
  window.addEventListener("mouseup", () => {
    document.documentElement.classList.remove("bean-moving");
    if (dragging && !moved) {
      if (mode === "normal" || mode === "hover") setMenuOpen(true);
      else if (mode === "menu") setMenuOpen(false);
    }
    dragging = false;
  });
}
