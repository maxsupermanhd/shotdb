// The panel of the shooter's rounds.
import { progress } from "./queue";
import { state } from "./state";
import { shellType } from "./tooltips";
import { $, esc, save } from "./util";

// The shooter's rounds at the range: click one to fire only it, click it again for the best of all.
export function roundsPanel() {
  const panel = $("#rounds");
  const r = state.rounds;
  const focused = panel.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.index : undefined;
  roundsWidth = 0;
  $(".bar").classList.remove("under");
  panel.classList.toggle("forced", state.round >= 0);
  if (!state.shooter) {
    panel.innerHTML = `<div class="rounds-head">Pick a shooter: its gun and rounds show here</div>`;
    return;
  }
  if (!r) return panel.replaceChildren();
  if (!r.rounds.length) {
    panel.innerHTML = `<div class="rounds-head">No gun of 20 mm or more that attacks armour</div>`;
    return;
  }
  const head = state.round >= 0
    ? `<span>only <b>${esc(r.rounds[state.round].name)}</b>, ${r.range} m, ${state.lines} lines</span> <span>Click it again for the best of all</span>`
    : `<span>best of ${r.rounds.length} round${r.rounds.length === 1 ? "" : "s"} per target, ${r.range} m, ${state.lines} lines a round</span> <span>Click a round to fire only it</span>`;
  const toggle = `<button id="rounds-toggle" class="chip" aria-expanded="${roundsOpen}">${roundsOpen ? "Hide" : "Show"} the round${r.rounds.length === 1 ? "" : "s"}</button>`;
  panel.classList.toggle("closed", !roundsOpen);
  const guns = [...new Set(r.rounds.map((s) => s.gun))].map((gun) => r.rounds.filter((s) => s.gun === gun));
  const tables = (most: number) => guns.map((list) => {
    const size = Math.ceil(list.length / Math.ceil(list.length / most));
    const out: string[] = [];
    for (let k = 0; k < list.length; k += size) {
      const rows = list.slice(k, k + size).map((s) => {
        const filler = s.filler ? `${+(s.filler * 1000).toFixed(1)} <span class="muted">${esc(s.explosive.replaceAll("_", " "))}</span>` : "";
        return `<tr class="round${s.index === state.round ? " forced" : ""}" data-index="${s.index}" tabindex="0" role="button" aria-pressed="${s.index === state.round}"><td>${esc(s.name)}</td>`
          + `<td>${shellType(s.type)}${s.dive ? ` <span class="muted">↓${Math.round(s.dive)}°</span>` : ""}${s.above ? ` <span class="muted">top</span>` : ""}</td><td>${s.count ? `${s.count} × ` : ""}${+s.caliber.toFixed(1)}</td><td>${s.mass.toFixed(s.mass >= 1 ? 2 : 3)}</td><td>${s.speed}</td>`
          + `<td>${s.short ? "out of range" : Math.round(s.pen)}</td><td>${filler}</td><td class="r-wins">0</td></tr>`;
      }).join("");
      out.push(`<table><caption>${esc(list[0].gun)}</caption>`
        + `<tr><th></th><th>type</th><th>mm</th><th>kg</th><th title="muzzle speed">m/s</th><th title="flat penetration at ${r.range} m">pen mm</th><th title="filler mass and explosive">filler g</th><th title="targets this round was best on">best</th></tr>`
        + rows + `</table>`);
    }
    return out.join("");
  }).join("");
  // Each gun's rounds go in tables of at most a number of rows, side by side. The rounds stand right of the
  // search section or under it. The page tries each layout and keeps the lowest header, so that no round is
  // hidden. On a tie, it keeps the rounds at the right, and then more rows.
  const bar = panel.parentElement!;
  const most = Math.max(...guns.map((l) => l.length));
  const show = (under: boolean, n: number) => {
    bar.classList.toggle("under", under);
    panel.innerHTML = `<div class="rounds-head">${toggle}${head}</div><div class="rounds-list">${tables(n)}</div>`;
    return bar.offsetHeight;
  };
  let best = { under: false, n: 0 }, low = Infinity;
  for (const under of [false, true]) {
    for (let n = Math.min(3, most); n <= most; n++) {
      const h = show(under, n);
      if (h < low || (h === low && under === best.under)) [best, low] = [{ under, n }, h];
    }
  }
  show(best.under, best.n);
  if (focused) panel.querySelector<HTMLElement>(`.round[data-index="${focused}"]`)?.focus();
  roundsWidth = panel.parentElement!.clientWidth;
}
let roundsOpen = localStorage.getItem("shotdb.rounds") === "1"; // only a narrow window can close the tables
export let roundsWidth = 0; // of the header at the last layout of the rounds

export function toggleRounds() {
  roundsOpen = !roundsOpen;
  save("shotdb.rounds", roundsOpen ? "1" : "0");
  roundsPanel();
  progress();
  $("#rounds-toggle").focus();
}

export function highlightRound(index: number) {
  document.querySelectorAll<HTMLElement>("#rounds .round").forEach((el) => el.classList.toggle("hl", Number(el.dataset.index) === index));
}
