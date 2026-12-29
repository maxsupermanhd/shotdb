// The box that picks the shooter.
import { lines, model, run, tracer } from "./settings";
import { br, name, nation, RANKS, shootable, state } from "./state";
import { cards } from "./trees";
import { $, esc } from "./util";

type Vehicle = { id: string; label: string; key: string; note: string };
let picks: Vehicle[] = []; // the units that can shoot, by name
let found: Vehicle[] = []; // those in the open list
let at = -1; // the marked one of found

// The picker finds a vehicle by a part of its name, without case, spaces and signs: "t34" finds the T-34.
const plain = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");

function matches(text: string) {
  const q = plain(text);
  if (!q) return [];
  // the whole name first, then the start of the name, then the start of a word
  const rank = (p: Vehicle) => {
    const own = plain(name(p.id));
    if (own === q || plain(p.label) === q) return 0;
    if (own.startsWith(q)) return 1;
    return name(p.id).split(/[\s(\-.]+/).some((w) => plain(w).startsWith(q)) ? 2 : 3;
  };
  return picks.filter((p) => p.key.includes(q)).map((p) => ({ p, r: rank(p) })).sort((a, b) => a.r - b.r).map(({ p }) => p);
}

export function setupPicker() {
  const input = $<HTMLInputElement>("#shooter");
  const list = $("#shooter-list");
  const close = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };
  const mark = (i: number) => {
    at = i;
    [...list.children].forEach((el, k) => el.setAttribute("aria-selected", String(k === i)));
    const el = list.children[i];
    if (!found.length || !el) return input.removeAttribute("aria-activedescendant");
    input.setAttribute("aria-activedescendant", el.id);
    el.scrollIntoView({ block: "nearest" });
  };
  const show = () => {
    const text = input.value.trim();
    found = text ? matches(text) : picks;
    list.innerHTML = found.map((p, i) => `<li id="pick-${i}" role="option" data-i="${i}"><span>${esc(name(p.id))}</span><span class="muted">${esc(p.note)}</span></li>`).join("")
      || `<li class="muted">${picks.length ? `No vehicle matches ${esc(text)}` : "Open the game folder first"}</li>`;
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    mark(text ? 0 : -1);
  };
  const pick = (p: Vehicle | undefined) => {
    if (!p) return;
    close();
    selectShooter(p.id);
    input.value = p.label;
    input.select();
  };
  input.addEventListener("input", show);
  input.addEventListener("focus", () => input.select());
  input.addEventListener("blur", () => {
    close();
    if (state.shooter) input.value = pickerLabel(state.shooter);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.hidden) return show();
      if (found.length) mark((at + (e.key === "ArrowDown" ? 1 : at < 0 ? 0 : -1) + found.length) % found.length);
    } else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      if (list.hidden && input.value !== (state.shooter && pickerLabel(state.shooter))) show();
      if (!list.hidden) pick(found[at]);
    } else if (e.key === "Escape" && !list.hidden) {
      e.stopPropagation();
      close();
    }
  });
  // a press on the list keeps the focus in the box
  list.addEventListener("mousedown", (e) => e.preventDefault());
  list.addEventListener("click", (e) => pick(found[Number((e.target as Element).closest<HTMLElement>("[data-i]")?.dataset.i ?? -1)]));
  fillPicker();
}

// Units with the same name, nation and BR get what makes them different: the premium column, else the id.
export function fillPicker() {
  const ids = [...cards.keys()].filter(shootable);
  ids.sort((a, b) => name(a).localeCompare(name(b)));
  const base = (id: string) => `${name(id)} (${nation(state.game.get(id)!.country)}, ${br(id).toFixed(1)}`;
  const premium = new Set(state.trees.flatMap((t) => t.ranks.flatMap((r) => (r.premium.rows ?? []).flat().flatMap((cell) => cell?.map((c) => c.id) ?? []))));
  const twins = new Map<string, string[]>();
  for (const id of ids) twins.set(base(id), [...twins.get(base(id)) ?? [], id]);
  picks = ids.map((id) => {
    const same = twins.get(base(id))!;
    const u = state.game.get(id)!;
    let more = "";
    if (same.length > 1) {
      const alone = same.filter((x) => premium.has(x) === premium.has(id)).length === 1;
      more = !alone ? `, ${id}` : premium.has(id) ? ", premium" : ", researchable";
    }
    const label = `${base(id)}${more})`;
    const note = [nation(u.country), u.rank ? `rank ${RANKS[u.rank - 1]}` : "", br(id).toFixed(1)].filter(Boolean).join(", ")
      + (more || (premium.has(id) ? ", premium" : ""));
    return { id, label, key: plain(label), note };
  });
}

export function pickerLabel(id: string) {
  return picks.find((p) => p.id === id)?.label ?? name(id);
}

// The search box is a clear pick, so it runs with no question. A new shooter fires the best of all rounds.
function selectShooter(id: string) {
  run({ shooter: id, round: id === state.shooter ? state.round : -1, lines: lines(), opts: model(), tracer: tracer() });
}
