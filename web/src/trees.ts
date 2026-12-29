// The tech trees: the cards, the views and the pictures, which come from the static content of the wiki.
import { progress, runNext } from "./queue";
import { roundsPanel, roundsWidth, toggleRounds } from "./rounds";
import { asking, choose, lines, model, tracer } from "./settings";
import { br, name, RANKS, shootable, state, type TreeView } from "./state";
import { cardGains, clearTip, details, docked, hideTip, roundTooltip, setDetails, showTooltip, tipCard } from "./tooltips";
import { $, esc, pct, save, still, typing } from "./util";
import { tell } from "./workers";
import type { Card, Grid } from "./types";

const TILE_MIN = 8, TILE_MAX = 70; // TILE_MAX: the height of the unit pictures and the view bars

export const cards = new Map<string, HTMLElement[]>(); // unit id -> card elements
// Icons load when a card comes near the view.
const icons = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    icons.unobserve(e.target);
    loadIcon(e.target as HTMLElement);
  }
}, { root: $("#trees").parentElement, rootMargin: "400px" });

export function setupTrees() {
  const main = $("#trees");
  const tip = $("#tooltip");
  main.addEventListener("click", (e) => {
    const card = (e.target as Element).closest<HTMLElement>(".card[data-id]");
    const id = card?.dataset.id;
    if (id && shootable(id)) choose({ shooter: id, round: id === state.shooter ? state.round : -1, lines: lines(), opts: model(), tracer: tracer() }, `Shoot with ${name(id)}?`);
  });
  // The scroll to the pinned card makes the browser send mouse events without a move. Only a real move ends the pin.
  const isPinned = () => tip.classList.contains("pinned");
  addEventListener("pointermove", (e) => {
    if (e.movementX || e.movementY) tip.classList.remove("pinned");
  }, { passive: true });
  main.addEventListener("mouseover", (e) => {
    const card = (e.target as Element).closest<HTMLElement>("[data-id]");
    if (!card || isPinned()) return;
    runNext(card.dataset.id!);
    showTooltip(card);
  });
  // Tab goes to one card, and the arrow keys go from it to the card next to it.
  main.addEventListener("focusin", (e) => {
    const card = (e.target as Element).closest<HTMLElement>(".card");
    if (!card) return;
    tabStop(card);
    if (!card.matches(":focus-visible")) return;
    tip.classList.remove("pinned");
    runNext(card.dataset.id!);
    showTooltip(card);
  });
  main.addEventListener("focusout", () => isPinned() || tipCard?.matches(":hover") || hideTip());
  main.addEventListener("keydown", (e) => {
    const card = (e.target as Element).closest<HTMLElement>(".card");
    if (!card || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation(); // Enter would also answer the question that the click asks
      card.click();
      return;
    }
    const step = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation(); // the arrow keys change the nation when no card has the focus
    const next = nextCard(card, ...step);
    if (!next) return;
    next.focus({ preventScroll: true });
    // the scroll hides the tooltip of a card, so it comes after the focus and shows it again
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    requestAnimationFrame(() => requestAnimationFrame(() => document.activeElement === next && showTooltip(next)));
  });
  main.addEventListener("mouseleave", () => isPinned() || hideTip());
  main.parentElement!.addEventListener("scroll", () => isPinned() || hideTip(), { passive: true });
  main.addEventListener("mouseout", (e) => {
    if (!isPinned() && !(e.relatedTarget instanceof Element && e.relatedTarget.closest("[data-id]"))) hideTip();
  });
  const rounds = $("#rounds");
  rounds.addEventListener("mouseover", (e) => {
    const row = (e.target as Element).closest<HTMLElement>(".round");
    if (row) roundTooltip(row, state.rounds!.rounds[Number(row.dataset.index)]);
  });
  rounds.addEventListener("mouseout", (e) => {
    if (!(e.relatedTarget instanceof Element && e.relatedTarget.closest(".round"))) hideTip();
  });
  rounds.addEventListener("focusin", (e) => {
    const row = (e.target as Element).closest<HTMLElement>(".round:focus-visible");
    if (row) roundTooltip(row, state.rounds!.rounds[Number(row.dataset.index)]);
  });
  rounds.addEventListener("focusout", hideTip);
  rounds.addEventListener("keydown", (e) => {
    const row = (e.target as Element).closest<HTMLElement>(".round");
    if (!row || e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    row.click();
  });
  rounds.addEventListener("click", (e) => {
    if ((e.target as Element).closest("#rounds-toggle")) return toggleRounds();
    const row = (e.target as Element).closest<HTMLElement>(".round");
    if (!row) return;
    const i = Number(row.dataset.index);
    const round = state.round === i ? -1 : i;
    const r = state.rounds!.rounds;
    choose({ shooter: state.shooter, round, lines: lines(), opts: model(), tracer: tracer() }, round < 0 ? `Fire the best of all ${r.length} rounds?` : `Fire only ${r[i].name}?`);
  });
  addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "d" || !tipCard || e.altKey || e.ctrlKey || e.metaKey || typing(e)) return;
    setDetails(!details);
  });
  docked.addEventListener("change", clearTip);
  $("#pause").addEventListener("click", () => tell({ op: "pause" }));
  new ResizeObserver(() => {
    if (!state.rounds?.rounds.length || $(".bar").clientWidth === roundsWidth) return;
    roundsPanel();
    progress();
  }).observe($(".bar"));
}

let stop: HTMLElement | null = null; // the card that Tab goes to

function tabStop(card: HTMLElement | undefined) {
  if (!card) return;
  if (stop) stop.tabIndex = -1;
  stop = card;
  card.tabIndex = 0;
}

// The nearest shown card in a direction. A step to the side counts more than a step ahead, so the keys stay in the line.
function nextCard(from: HTMLElement, dx: number, dy: number) {
  const a = from.getBoundingClientRect();
  let best: HTMLElement | undefined, low = Infinity;
  for (const el of $("#trees").querySelectorAll<HTMLElement>(".card")) {
    if (el === from || !el.offsetParent) continue;
    const b = el.getBoundingClientRect();
    const x = b.left - a.left, y = b.top - a.top;
    const ahead = x * dx + y * dy, side = Math.abs(x * dy) + Math.abs(y * dx);
    if (ahead < a.width / 4) continue;
    const far = ahead + 4 * side;
    if (far < low) [best, low] = [el, far];
  }
  return best;
}

export function render() {
  const main = $("#trees");
  const nav = $("#nations");
  clearTip();
  main.replaceChildren();
  nav.replaceChildren();
  cards.clear();
  icons.disconnect();
  for (const tree of state.trees) {
    const chip = document.createElement("button");
    chip.className = "chip";
    chip.textContent = tree.name;
    chip.dataset.country = tree.country;
    chip.addEventListener("click", () => {
      if (state.view === "nation") return showNation(tree.country);
      state.nations ??= new Set(state.trees.map((t) => t.country));
      state.nations.has(tree.country) ? state.nations.delete(tree.country) : state.nations.add(tree.country);
      applyNations();
    });
    nav.append(chip);
    if (state.view === "horizontal") continue;

    const head = document.createElement("h2");
    head.className = `nation-head n-${tree.country}`;
    head.innerHTML = `<span>${esc(tree.name)}</span><span class="sub">Researchable</span><span class="sub">Premium</span>`;
    main.append(head);

    for (const rank of tree.ranks) {
      const block = document.createElement("section");
      block.className = `rank n-${tree.country}`;
      block.style.gridRow = String(rank.n + 1);
      block.innerHTML = `<div class="rank-label">Rank ${RANKS[rank.n - 1]}</div>`;
      const body = document.createElement("div");
      body.className = "rank-body";
      body.append(grid(rank.research, "research"), grid(rank.premium, "premium"));
      block.append(body);
      main.append(block);
    }
  }
  if (state.view === "horizontal") horizontal(main);
  // The queue can be older than the trees: the held data of an older open shows after the queue of that open started.
  cards.get(state.shooter)?.forEach((el) => el.classList.add("shooter"));
  for (const id of state.started) cards.get(id)?.forEach((el) => el.classList.add("running"));
  for (const id of state.results.keys()) paint(id);
  applyNations();
  markRuler();
  centerShooter();
}

const NAME_W = 120; // px, the column of the nation names in the horizontal view
const SLOT = 96; // px, a card and the gap after it
const RANK_GAP = 24; // px between two rank columns
const HEAD_H = 44; // px, the nation names or the ruler that stay at the top of the view

// The horizontal view: each nation tree on its side. Each nation is a band, and each research or premium line is
// a row of the band. The columns are the ranks. A rank column is as wide as the widest nation needs at that rank,
// so the ranks line up in all bands. In a rank, the rows of the game tree are the x order. The cards of a folder
// stand side by side, and an x place is as wide as the largest folder at that place in the nation.
function horizontal(main: HTMLElement) {
  const ranks = [...new Set(state.trees.flatMap((t) => t.ranks.map((r) => r.n)))].sort((a, b) => a - b);
  if (!ranks.length) return;
  const col = new Map(ranks.map((n, i) => [n, i + 2]));
  const places = (g: Grid) => (g.rows ?? []).map((row) => Math.max(0, ...row.map((cell) => cell?.length ?? 0)));
  const width = (g: Grid) => places(g).reduce((a, p) => a + p * SLOT, 0) - 4;
  const rankW = new Map<number, number>();
  for (const tree of state.trees) {
    for (const r of tree.ranks) rankW.set(r.n, Math.max(rankW.get(r.n) ?? 0, width(r.research), width(r.premium)));
  }
  main.style.setProperty("--hcols", `${NAME_W}px ${ranks.map((n) => `${rankW.get(n)}px`).join(" ")}`);
  main.style.setProperty("--rank-gap", `${RANK_GAP}px`);

  const ruler = document.createElement("div");
  ruler.className = "h-ruler";
  ruler.innerHTML = `<div class="h-corner">Rank</div>` + ranks.map((n) => `<div class="h-rank" data-rank="${n}">Rank ${RANKS[n - 1]}</div>`).join("");
  main.append(ruler);
  for (const tree of state.trees) {
    // the lines of the tree: the columns of the game tree grids that hold a card in a rank
    const lines = (kind: "research" | "premium") => [...new Set(tree.ranks.flatMap((r) => (r[kind].rows ?? []).flatMap((row) => row.flatMap((cell, c) => (cell?.length ? [c] : [])))))].sort((a, b) => a - b);
    const research = lines("research"), premium = lines("premium");
    const r = research.length, p = premium.length;
    const rows = r + (p ? p + 1 : 0);
    const band = document.createElement("section");
    band.className = `h-band n-${tree.country}`;
    band.innerHTML = ranks.slice(1).map((n) => `<i class="h-guide" style="grid-column:${col.get(n)};grid-row:1 / span ${rows}"></i>`).join("")
      + `<div class="h-name" style="grid-row:1 / span ${Math.max(1, r)}"><span class="h-label"><b>${esc(tree.name)}</b><span class="sub">Researchable</span></span></div>`
      + (p ? `<i class="h-split" style="grid-row:${r + 1}"></i><div class="h-name" style="grid-row:${r + 1} / span ${p + 1}"><span class="h-label"><b>${esc(tree.name)}</b><span class="sub">Premium</span></span></div>` : "");
    for (const rank of tree.ranks) {
      for (const [kind, list, first] of [["research", research, 1], ["premium", premium, r + 2]] as const) {
        const g = rank[kind];
        const template = places(g).map((n) => `${Math.max(0, n * SLOT - 4)}px`).join(" ");
        list.forEach((c, i) => {
          const stacks = (g.rows ?? []).flatMap((row, x) => (row[c]?.length ? [{ x, cell: row[c]! }] : []));
          if (!stacks.length) return;
          const line = document.createElement("div");
          line.className = "h-cell";
          line.style.gridArea = `${first + i} / ${col.get(rank.n)}`;
          line.style.gridTemplateColumns = template;
          for (const { x, cell } of stacks) {
            const stack = document.createElement("div");
            stack.className = "h-stack";
            stack.style.gridColumn = String(x + 1);
            stack.append(...cell.map(card));
            line.append(stack);
          }
          band.append(line);
        });
      }
    }
    main.append(band);
  }
}

export function markRuler() {
  const rank = state.game.get(state.shooter)?.rank;
  document.querySelectorAll<HTMLElement>(".h-rank").forEach((el) => el.classList.toggle("at", Number(el.dataset.rank) === rank));
}

// Scrolls to the shooter's card, unless it is in view already. The horizontal view also goes to the shooter's rank
// column. When that column is wider than the view, the card goes to the middle of the view, or the column start comes
// to the left when the shooter's nation is hidden. The nation view changes to the shooter's nation.
export function centerShooter() {
  const view = $("main.trees");
  const behavior: ScrollBehavior = still.matches ? "instant" : "smooth";
  const u = state.game.get(state.shooter);
  if (state.view === "nation" && u) showNation(u.country, false);
  const el = cards.get(state.shooter)?.find((c) => c.offsetParent);
  tabStop(el);
  const box = view.getBoundingClientRect();
  const r = el?.getBoundingClientRect();
  let left = view.scrollLeft, top = view.scrollTop;
  if (r) {
    if (r.top < box.top + HEAD_H || r.bottom > box.top + view.clientHeight) top += (r.top + r.bottom) / 2 - box.top - view.clientHeight / 2;
    if (r.left < box.left || r.right > box.left + view.clientWidth) left += (r.left + r.right) / 2 - box.left - view.clientWidth / 2;
  }
  if (state.view === "horizontal") {
    const label = document.querySelector<HTMLElement>(`.h-rank[data-rank="${u?.rank}"]`);
    if (!label) left = 0;
    else {
      const room = view.clientWidth - NAME_W;
      const start = label.offsetLeft - NAME_W - RANK_GAP / 2;
      const w = label.offsetWidth + RANK_GAP;
      left = start + (w - room) / 2;
      if (w > room) {
        const x = r ? r.left + r.width / 2 - $("#trees").getBoundingClientRect().left : 0;
        left = r ? Math.min(Math.max(x - NAME_W - room / 2, start), start + w - room) : start;
      }
    }
  }
  if (left !== view.scrollLeft || top !== view.scrollTop) view.scrollTo({ left, top, behavior });
}

function grid({ cols, rows }: Grid, kind: string) {
  const table = document.createElement("table");
  table.className = `grid ${kind}`;
  for (const row of rows ?? []) {
    const tr = table.insertRow();
    for (let c = 0; c < cols; c++) {
      const td = tr.insertCell();
      const cell = row[c];
      if (!cell) continue;
      const stack = document.createElement("div");
      stack.className = "stack";
      stack.append(...cell.map(card));
      td.append(stack);
    }
  }
  return table;
}

function card(cell: Card) {
  const el = document.createElement("div");
  el.className = `card${cell.prem ? " prem" : ""}${cell.squad ? " squad" : ""}`;
  el.dataset.id = cell.id;
  el.tabIndex = -1;
  el.setAttribute("role", "button");
  el.innerHTML = `<span class="card-name">${esc(name(cell.id))}</span><span class="card-br"></span><span class="card-score"></span>`
    + `<span class="card-views"><i></i><i></i><i></i></span><span class="card-gain" hidden><i class="run"></i><i class="dots"></i><i class="tick"></i></span>`;
  el.classList.toggle("nodata", !state.game.has(cell.id));
  el.querySelector(".card-br")!.textContent = shootable(cell.id) ? br(cell.id).toFixed(1) : "no BR";
  label(el);
  track(cell.id, el);
  icons.observe(el);
  return el;
}

// What a screen reader says for a card.
export function label(el: HTMLElement) {
  const id = el.dataset.id!;
  const res = state.results.get(id);
  const text = !res ? "" : "error" in res ? ", failed" : res.shell ? `, score ${pct(res.score)}` : "";
  el.setAttribute("aria-label", `${name(id)}, ${shootable(id) ? `BR ${br(id).toFixed(1)}` : "no BR"}${text}`);
}

function loadIcon(el: HTMLElement) {
  const img = document.createElement("img");
  img.className = "card-icon";
  img.alt = "";
  img.draggable = false; // else a drag of the horizontal view drags the picture
  img.src = `https://static.encyclopedia.warthunder.com/slots/${el.dataset.id}.png`;
  img.addEventListener("error", () => img.remove());
  el.prepend(img);
}

function track(id: string, el: HTMLElement) {
  let els = cards.get(id);
  if (!els) cards.set(id, (els = []));
  els.push(el);
}

function applyNations() {
  const one = state.view === "nation";
  if (one && state.trees.length && !state.trees.some((t) => t.country === state.nation)) state.nation = state.trees[0].country;
  document.body.classList.toggle("one-nation", one);
  document.body.classList.toggle("compact", state.view === "compact");
  document.body.classList.toggle("horizontal", state.view === "horizontal");
  document.querySelectorAll<HTMLElement>(".view-ctl .chip").forEach((b) => {
    b.classList.toggle("on", b.dataset.view === state.view);
    b.setAttribute("aria-pressed", String(b.dataset.view === state.view));
  });
  let col = 0;
  for (const tree of state.trees) {
    const on = one ? tree.country === state.nation : !state.nations || state.nations.has(tree.country);
    if (on) col++;
    document.querySelectorAll<HTMLElement>(`.n-${tree.country}`).forEach((el) => {
      el.hidden = !on;
      if (state.view !== "horizontal") el.style.gridColumn = String(col);
    });
    const chip = $(`#nations .chip[data-country="${tree.country}"]`);
    chip.classList.toggle("on", on);
    chip.setAttribute("aria-pressed", String(on));
  }
  shooterNation();
  syncUrl();
  fitCompact();
  sides();
  if (!stop?.offsetParent) tabStop([...$("#trees").querySelectorAll<HTMLElement>(".card")].find((el) => el.offsetParent));
}

// The chip of the shooter's nation has a mark of its own, in each view.
export function shooterNation() {
  const country = state.game.get(state.shooter)?.country;
  document.querySelectorAll<HTMLElement>("#nations .chip").forEach((chip) => {
    const mark = chip.dataset.country === country;
    chip.classList.toggle("shooter-nation", mark);
    chip.title = mark ? "The nation of the shooter" : "";
  });
}

const SIDE_MIN = 56; // px; under this, the side controls go into the line of nation chips

// the nation at step steps from the shown one, around the end of the list
function neighbour(step: number) {
  const i = state.trees.findIndex((t) => t.country === state.nation);
  return state.trees[(i + step + state.trees.length) % state.trees.length];
}

// Shows the tree of country in the nation view. The new tree slides in from the side of its chip,
// or from the side of the step (-1 or 1), unless the user asks for reduced motion.
export function showNation(country: string, slide = true, step = 0) {
  const from = state.trees.findIndex((t) => t.country === state.nation);
  const to = state.trees.findIndex((t) => t.country === country);
  if (to < 0 || country === state.nation) return;
  state.nation = country;
  save("shotdb.nation", country);
  applyNations();
  const view = $("#trees").parentElement!;
  view.scrollTo({ left: 0, top: 0 });
  if (slide && !still.matches) {
    $("#trees").animate([{ transform: `translateX(${(step || to - from) > 0 ? 64 : -64}px)`, opacity: 0 }, { transform: "none", opacity: 1 }],
      { duration: 220, easing: "cubic-bezier(.2, .7, .3, 1)" });
  }
}

// In the nation view, the free space at the left and the right of the tree are the controls for the previous
// and the next nation. They stay in place while the trees scroll.
function sides() {
  const main = $("main.trees");
  const one = state.view === "nation" && state.trees.length > 1;
  const side = one ? Math.floor((main.clientWidth - $("#trees").offsetWidth) / 2) : 0;
  const wide = side >= SIDE_MIN;
  for (const [id, step] of [["#side-prev", -1], ["#side-next", 1]] as const) {
    const button = $(id);
    button.hidden = !wide;
    if (!wide) continue;
    const name = neighbour(step).name;
    button.style.width = `${side}px`;
    button.style.bottom = `${main.offsetHeight - main.clientHeight}px`;
    button.querySelector(".side-name")!.textContent = name;
    button.title = `${step < 0 ? "Previous" : "Next"} nation: ${name}`;
  }
  $("#side-next").style.right = `${main.offsetWidth - main.clientWidth}px`;
  $("#step-prev").hidden = $("#step-next").hidden = !one || wide;
}

// Vertical, Horizontal, Compact or one nation; in the nation view the left and right arrow keys change the nation.
export function setupView() {
  const set = (view: TreeView) => {
    if (view === state.view) return;
    if (view === "nation") state.nation = state.game.get(state.shooter)?.country ?? state.trees[0]?.country ?? "";
    // the horizontal view has cards of its own
    const build = (view === "horizontal") !== (state.view === "horizontal");
    state.view = view;
    save("shotdb.view", view);
    localStorage.removeItem("shotdb.compact");
    hideTip();
    $("#trees").parentElement!.scrollTo({ left: 0, top: 0 });
    if (build) {
      $("#trees").style.removeProperty("--hcols");
      render();
    } else {
      applyNations();
      centerShooter();
    }
  };
  document.querySelectorAll<HTMLElement>(".view-ctl .chip").forEach((b) => b.addEventListener("click", () => set(b.dataset.view as TreeView)));
  const main = $("main.trees");
  for (const [ids, step] of [[["#side-prev", "#step-prev"], -1], [["#side-next", "#step-next"], 1]] as const) {
    for (const id of ids) $(id).addEventListener("click", () => showNation(neighbour(step).country, true, step));
    // the side controls lie over the view, so the wheel goes on to the trees under them
    $(ids[0]).addEventListener("wheel", (e) => {
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? main.clientHeight : 1;
      main.scrollBy(e.deltaX * k, e.deltaY * k);
    }, { passive: false });
  }
  addEventListener("keydown", (e) => {
    if (state.view !== "nation" || !state.trees.length || asking || $<HTMLDialogElement>("#settings").open || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (typing(e)) return;
    e.preventDefault();
    const step = e.key === "ArrowRight" ? 1 : -1;
    showNation(neighbour(step).country, true, step);
  });
  // the view changes size with the window and with the header (the rounds panel)
  let width = 0;
  const resized = new ResizeObserver(() => {
    // The trial layouts of fitCompact stop a scroll that runs, so a new height alone does not start them.
    if (main.clientWidth !== width) fitCompact();
    width = main.clientWidth;
    sides();
  });
  resized.observe(main);
  resized.observe($("#trees"));
  setupDrag(main);
  applyNations();
}

const DRAG = 5; // px; a press that moves less is a click

// In the horizontal view, a drag with the left mouse button moves the view. A drag is not a click on a card.
function setupDrag(view: HTMLElement) {
  let drag: { x: number; y: number; left: number; top: number; moved: boolean } | null = null;
  let swallow = false;
  view.addEventListener("pointerdown", (e) => {
    if (state.view !== "horizontal" || e.pointerType !== "mouse" || e.button !== 0) return;
    // a press on the scrollbars is not a drag
    const r = view.getBoundingClientRect();
    if (e.clientX - r.left >= view.clientLeft + view.clientWidth || e.clientY - r.top >= view.clientTop + view.clientHeight) return;
    if ((e.target as Element).closest("button, input, select, a")) return;
    drag = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop, moved: false };
  });
  addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG) return;
      drag.moved = true;
      document.body.classList.add("dragging");
      hideTip();
    }
    view.scrollTo(drag.left - dx, drag.top - dy);
  });
  const end = () => {
    if (drag?.moved) {
      // the click comes after pointerup in the same task
      swallow = true;
      setTimeout(() => (swallow = false));
    }
    drag = null;
    document.body.classList.remove("dragging");
  };
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
  view.addEventListener("click", (e) => {
    if (!swallow) return;
    e.stopPropagation();
    e.preventDefault();
  }, true);
}

// The compact grid is only as wide as the shown trees, and its width is linear in the tile
// size. Two trial layouts give the line, which gives the largest tile that fits the view's width.
function fitCompact() {
  const main = $("#trees");
  const note = $("#compact-note");
  if (state.view !== "compact" || !main.querySelector(".nation-head:not([hidden])")) {
    main.style.removeProperty("--tile");
    main.style.removeProperty("--pic");
    note.textContent = "";
    return;
  }
  const width = (s: number) => {
    main.style.setProperty("--tile", `${s}px`);
    return main.offsetWidth;
  };
  const w1 = width(10), w2 = width(20);
  const dw = (w2 - w1) / 10;
  // one pixel spare for rounding; the vertical scrollbar takes its width from the view
  const tile = Math.min(TILE_MAX, Math.floor((main.parentElement!.clientWidth - 1 - (w1 - 10 * dw)) / dw));
  const w = Math.max(TILE_MIN, tile);
  width(w);
  // the view bars take the bottom 4 px of the square
  main.style.setProperty("--pic", `${w - 4}px`);
  main.classList.toggle("small-tiles", w < 24);
  note.textContent = tile >= TILE_MIN ? `${w} px` : `does not fit at ${TILE_MIN} px: scroll`;
  note.title = tile >= TILE_MIN ? "" : `The shown trees need tiles below ${TILE_MIN} px to fit the window width. Show fewer nations or use a wider window.`;
}

export function paint(id: string) {
  const res = state.results.get(id);
  if (!res) return;
  for (const el of cards.get(id) ?? []) {
    el.classList.remove("running");
    el.classList.add("done");
    label(el);
    if ("error" in res || !res.shell) {
      el.classList.add("void");
      continue;
    }
    el.style.setProperty("--bg", color(res.score));
    el.querySelector(".card-score")!.textContent = String(Math.round(res.score * 100));
    el.querySelectorAll<HTMLElement>(".card-views i").forEach((i, v) => (i.style.background = color(res.views[v]?.score ?? 0, 46)));
    const bar = el.querySelector<HTMLElement>(".card-gain")!;
    bar.hidden = !res.shell.followUps || !state.opts?.followUps && !state.opts?.pairs;
    if (bar.hidden) continue;
    const [first, follow, pairs] = cardGains(res.views).map((g) => g * 100);
    const [run, dots, tick] = bar.children as HTMLCollectionOf<HTMLElement>;
    run.style.cssText = `left:${first}%;width:${follow - first}%;background:${color(follow / 100, 60)}`;
    dots.style.cssText = `left:${follow}%;width:${pairs - follow}%;color:${color(pairs / 100, 62)}`;
    tick.style.left = `${first}%`;
  }
}

function color(score: number, light = 30) {
  return `hsl(${Math.round(score * 125)} 58% ${light}%)`;
}

function syncUrl() {
  const p = new URLSearchParams(location.search);
  p.delete("shooter"); // the page does not pick a shooter by itself
  p.delete("mode");
  !state.nations || state.nations.size === state.trees.length ? p.delete("nations") : p.set("nations", [...state.nations].join(","));
  state.view === "vertical" ? p.delete("view") : p.set("view", state.view);
  state.view === "nation" ? p.set("nation", state.nation) : p.delete("nation");
  history.replaceState(null, "", `?${p}`);
}
