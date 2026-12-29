// The hover box of the cards and of the rounds.
import { highlightRound } from "./rounds";
import { br, name, nation, OUTCOME_LABEL, OUTCOMES, RANKS, shootable, state, VIEW_WEIGHT } from "./state";
import { $, esc, pct, save, secs } from "./util";
import type { Follow, Outcome, Plate, Shell, SimResult, View } from "./types";

export let tipCard: HTMLElement | null = null; // the card whose tooltip shows

// Draws the tooltip of a card again when the card is that of changed, or when its target still has no result:
// each other target then changes its place in the queue.
export function refreshTip(changed = "") {
  const id = tipCard?.dataset.id;
  if (!id || id !== changed && state.results.has(id)) return;
  showTooltip(tipCard!, $("#tooltip").classList.contains("pinned"));
}

// In a narrow window the box stands under the trees, so it covers no card and keeps the last details.
export const docked = matchMedia("(max-width: 1000px)");

export function hideTip() {
  if (docked.matches) return highlightRound(-1);
  clearTip();
}

export function clearTip() {
  tipCard = null;
  $("#tooltip").replaceChildren();
  $("#tooltip").hidden = true;
  highlightRound(-1);
}

export function shellType(t: string) {
  const types = [["apds_fs", "APFSDS"], ["apds", "APDS"], ["apcr", "APCR"], ["apcbc", "APCBC"], ["aphebc", "APHEBC"], ["aphe", "APHE"],
    ["apbc", "APBC"], ["apc", "APC"], ["heat_fs", "HEAT-FS"], ["heat", "HEAT"], ["hesh", "HESH"], ["atgm", "ATGM"], ["sam", "SAM"], ["aam", "SAM"], ["sap", "SAP"], ["ap", "AP"], ["he", "HE"]];
  return types.find(([p]) => t.startsWith(p))?.[1] ?? t;
}

function plateText(p: Plate) {
  return `${esc(p.name.replaceAll("_", " "))} <b>${Math.round(p.mm)}</b><span class="of">×${p.shots}</span>`;
}

// The score of view v: of the first shot (as the simulation gives it), with the follow-up kills, and with the pair kills
// too. See README.md, "Colours".
function gains(v: View) {
  const n = OUTCOMES.reduce((a, o) => a + (v.counts[o] ?? 0), 0);
  const f: Follow = v.follow ?? {};
  const kills = f.kills ?? 0;
  const pairs = f.pairs ? (f.pairKills ?? 0) / f.pairs * ((f.lines ?? 0) - kills) : 0;
  return n ? [v.score, v.score + 0.6 * kills / n, v.score + 0.6 * (kills + pairs) / n] : [v.score, v.score, v.score];
}

export function cardGains(views: View[]) {
  const out = [0, 0, 0];
  views.forEach((v, i) => gains(v).forEach((g, k) => (out[k] += VIEW_WEIGHT[i] * g)));
  return out;
}

function frac(a = 0, b = 0) {
  if (!b) return `<span class="z">–</span>`;
  return `<span${a ? "" : ` class="z"`}>${a}<span class="of">/${b}</span></span>`;
}

function num(n = 0) {
  return n ? String(n) : `<span class="z">0</span>`;
}

export const FORMULA = "Score = kills + 0.4 × pens that do not kill. Front counts 50%, side 30%, rear 20%.";
export let details = localStorage.getItem("shotdb.details") === "1"; // the hover box shows all values

export function setDetails(on: boolean) {
  details = on;
  save("shotdb.details", on ? "1" : "0");
  $<HTMLInputElement>("#details").checked = on;
  refreshTip(tipCard?.dataset.id);
}

function resultBody(res: SimResult, sh: Shell, kept: boolean) {
  const views = res.views;
  const lines = views.map((v) => OUTCOMES.reduce((a, o) => a + (v.counts[o] ?? 0), 0));
  const share = (i: number, ...of: Outcome[]) => of.reduce((a, o) => a + (views[i].counts[o] ?? 0), 0) / (lines[i] || 1);
  const row = (label: string, cell: (i: number) => string, cls = "") =>
    `<tr${cls ? ` class="${cls}"` : ""}><td>${label}</td>${views.map((_, i) => `<td>${cell(i)}</td>`).join("")}</tr>`;
  const kills = views.reduce((a, _, i) => a + VIEW_WEIGHT[i] * share(i, "kill"), 0);
  const range = state.opts!.range;
  return `<div class="tt-shot"><b>${esc(sh.name)}</b> <span class="muted">${shellType(sh.type)}, ${sh.short ? "out of range" : `${Math.round(sh.pen)} mm`} at ${range} m</span></div>`
    + (details ? shotMeta(sh) : "")
    + `<table class="tt-t"><tr><th></th>${views.map((v) => `<th>${v.name}</th>`).join("")}</tr>`
    + `<tr class="tt-bars"><td></td>${views.map((v) => `<td><span class="tt-bar">${OUTCOMES.map((o) => v.counts[o] ? `<i class="o-${o}" style="flex:${v.counts[o]}"></i>` : "").join("")}</span></td>`).join("")}</tr>`
    + row(`<i class="sw o-kill"></i>Kill`, (i) => pct(share(i, "kill")), "tt-first")
    + row(`<i class="sw o-pen"></i>Pen, no kill`, (i) => pct(share(i, "pen", "shatter")))
    + row(`<i class="sw o-nonpen"></i>No pen`, (i) => pct(share(i, "ricochet", "nonpen")))
    + row("Score", (i) => pct(views[i].score), "tt-total")
    + (details ? detailRows(sh, views, lines, row) : "")
    + `</table>`
    + (details ? `<div class="tt-sec">First armour hit <span class="muted">mean mm, × shots</span></div>`
      + views.map((v) => `<div class="tt-pl"><span>${v.name}</span><span>${v.plates.slice(0, 2).map(plateText).join(", ")}</span></div>`).join("") : "")
    + `<div class="tt-foot"><span>Kill <b>${pct(kills)}</b></span><span>Score <b>${pct(res.score)}</b></span></div>`
    + `<div class="tt-note">${FORMULA}</div>`
    + (details ? `<div class="tt-note">${res.shots} first shots${res.extra ? `, ${res.extra} extra shots` : ""}, ${kept ? "saved result" : `took ${Math.round(res.ms)} ms`}</div>` : "")
    + `<div class="tt-note">Press <kbd>D</kbd> for ${details ? "less" : "all values"}</div>`;
}

function shotMeta(sh: Shell) {
  const n = state.rounds?.rounds.length ?? 0;
  return `<div class="tt-meta">${esc(sh.gun)}, ${state.round >= 0 ? "only this round fires" : `best of ${n} round${n === 1 ? "" : "s"}`}, ${state.lines} shots a round`
    + `${sh.count ? `, ${sh.count} darts` : ""}${sh.followUps ? "" : `, guided${sh.dive ? `, hits ${sh.dive}° down` : ""}${sh.above ? ", top attack" : ""}`}</div>`;
}

function detailRows(sh: Shell, views: View[], lines: number[], row: (label: string, cell: (i: number) => string, cls?: string) => string) {
  const o = state.opts!;
  const follow = !!sh.followUps && o.followUps, pairs = !!sh.followUps && o.pairs;
  const fl = views.map((v): Follow => v.follow ?? {});
  const any = (k: keyof Follow) => fl.some((f) => f[k]);
  const sec = (label: string, note = "") => `<tr class="tt-sec"><td colspan="${views.length + 1}">${label} <span class="muted">${note}</span></td></tr>`;
  let rows = "";
  if (follow || pairs) {
    const g = views.map(gains);
    rows += sec("Score with extra shots")
      + (follow ? row("with follow-ups", (i) => `<i class="mk"><i class="run"></i></i>${pct(g[i][1])}`) : "")
      + (pairs ? row(follow ? "and with pairs" : "with pairs", (i) => `<i class="mk"><i class="dots"></i></i>${pct(g[i][2])}`) : "");
  }
  rows += sec("First shots", "count");
  for (const k of OUTCOMES) {
    if (views.some((v) => v.counts[k])) rows += row(`<i class="sw o-${k}"></i>${OUTCOME_LABEL[k]}`, (i) => num(views[i].counts[k]));
  }
  rows += row("All", (i) => String(lines[i]), "tt-total");
  if (follow && any("lines")) {
    const mean = (i: number, k: "shots" | "seconds") => fl[i].kills ? (fl[i][k]! / fl[i].kills!).toFixed(1) : `<span class="z">–</span>`;
    rows += sec("Follow-ups, same aim", `${sh.followUps} in ${secs(sh.followSec!)}`)
      + row("Kills after a pen", (i) => frac(fl[i].kills, fl[i].lines))
      + row("Follow-ups to the kill", (i) => mean(i, "shots"))
      + row("Seconds to the kill", (i) => mean(i, "seconds"));
  }
  if (any("pairs")) rows += sec("Pairs, two aims") + row("Kills by the pair", (i) => frac(fl[i].pairKills, fl[i].pairs));
  if (any("silenced")) {
    rows += sec("Target cannot fire back") + row("After the first shot", (i) => num(fl[i].silenced));
    if (sh.followUps) {
      rows += row(`3rd shot in time, ${secs(sh.thirdSec!)}`, (i) => frac(fl[i].third, fl[i].silenced))
        + row("Killed in 3 shots", (i) => frac(fl[i].thirdKills, fl[i].third));
    }
  }
  return rows;
}

// The details of a round of the shooter, under its table in the panel.
export function roundTooltip(el: HTMLElement, s: Shell) {
  const tip = $("#tooltip");
  const d = s.detail!;
  const { jet, burst, rocket, darts, fuse } = d;
  const range = state.rounds!.range;
  const row = (label: string, value: string) => `<tr><td>${label}</td><td>${value}</td></tr>`;
  const sec = (label: string, rows: string) => rows && `<tr class="tt-sec"><td colspan="2">${label}</td></tr>${rows}`;
  const mm = (v: number) => `<b>${v}</b> mm`;
  const reach = ([full, none]: [number, number]) => `<span class="of">full to ${full} m, none at ${none} m</span>`;
  const mass = (kg: number) => (kg >= 1 ? `${+kg.toFixed(2)} kg` : `${+(kg * 1000).toFixed(1)} g`);

  let pen = "";
  if (jet) {
    pen += row(jet.normal ? "HESH" : jet.efp ? "Formed projectile (EFP)" : "HEAT jet", mm(jet.pen))
      + row(`<span class="ind">reach</span>`, `${jet.length} m, -${jet.air} mm per m of air`)
      + (jet.normal ? row(`<span class="ind">angle</span>`, "does not count") : "")
      + (jet.down ? row(`<span class="ind">direction</span>`, `${jet.down}° down from the flight`) : "");
  }
  if (d.body !== undefined) pen += row(d.tandem ? "Tandem precharge" : jet ? "Missile body" : "Kinetic", mm(d.body));
  if (burst) {
    pen += row("Explosion", mm(burst.pen));
    if (burst.closed && burst.open) {
      pen += burst.closed.pen === burst.open.pen
        ? row("Overpressure", mm(burst.closed.pen))
        : row("Overpressure, closed", mm(burst.closed.pen)) + row("Overpressure, open", mm(burst.open.pen));
    }
    if (burst.fragPen) pen += row("Fragments", mm(burst.fragPen));
  }
  let blast = "";
  if (burst) {
    blast = row("Filler", `${mass(s.filler)} ${esc(s.explosive.replaceAll("_", " "))}`) + row("TNT equivalent", mass(burst.tnt))
      + row("Explosion", reach(burst.radius))
      + (burst.closed ? row("Overpressure, closed", reach(burst.closed.radius)) : "")
      + (burst.open ? row("Overpressure, open", reach(burst.open.radius)) : "")
      + (burst.fragDist ? row("Fragments", `to ${burst.fragDist} m`) : "");
  }
  let trigger = "";
  if (fuse) {
    trigger = row("Armed by", `${fuse.armour} mm`) + (jet && !rocket ? "" : row("Delay", `${fuse.delay} m`));
    if (fuse.radius) trigger += row("Proximity", `${fuse.radius} m, armed after ${fuse.arm} m`);
  }
  let flight = row(rocket ? "Launch, top speed" : "Muzzle speed", rocket ? `${rocket.start}, ${rocket.top} m/s` : `${s.speed} m/s`)
    + row(`Speed at ${range} m`, s.short ? "out of range" : `${d.impact} m/s`);
  if (s.above) flight += row("Top attack", `flies ${s.above} m above the aim`);
  if (s.dive) flight += row("Impact angle", `${s.dive}° down on level ground`);
  if (darts) flight += row("Darts", darts.before ? `${darts.count}, not yet apart: whole missile` : `${darts.count}, ${darts.side} m apart`) + row(`<span class="ind">separation</span>`, secs(darts.after));
  if (d.next) flight += row("Next shot", secs(d.next));
  tip.innerHTML = `<div class="tt-head"><span class="tt-title">${esc(s.name)}</span><span class="tt-br">${shellType(s.type)}</span></div>`
    + `<div class="tt-sub">${esc(s.gun)}, ${s.count ? `${s.count} × ` : ""}${+s.caliber.toFixed(1)} mm, ${mass(s.mass)}</div>`
    + `<table class="tt-t tt-round">${sec(`Penetration <span class="muted">flat, at ${range} m</span>`, pen)}${sec("Filler and reach", blast)}${sec("Fuse", trigger)}${sec("Flight", flight)}`
    + `${d.break ? sec("Core breaks", row("Plate", `${d.break.min} to ${d.break.max} mm`) + row("Speed", `over ${d.break.speed} m/s`)) : ""}</table>`;
  tip.classList.remove("pinned", "full");
  tipCard = null;
  tip.hidden = false;
  const rect = el.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - tip.offsetWidth - 8))}px`;
  // Under the table, so that the other rows stay in view.
  const top = el.closest("table")!.getBoundingClientRect().bottom + 6;
  tip.style.top = `${Math.max(8, Math.min(top, innerHeight - tip.offsetHeight - 8))}px`;
}

export function showTooltip(el: HTMLElement, pinned = false) {
  const tip = $("#tooltip");
  const id = el.dataset.id!;
  const u = state.game.get(id);
  const res = state.results.get(id);
  let body;
  if (!u) {
    body = `<div class="tt-pending">Not in the opened game data, not simulated</div>`;
  } else if (!state.shooter) {
    body = `<div class="tt-pending">No shooter picked. Click the card to shoot with it.</div>`;
  } else if (state.started.has(id)) {
    body = `<div class="tt-pending">Running now</div>`;
  } else if (!res) {
    const at = state.queue.indexOf(id);
    const ahead = state.queue.slice(0, Math.max(0, at)).filter((t) => !state.started.has(t) && !state.results.has(t)).length;
    body = `<div class="tt-pending">Queued: ${ahead} ahead in line${state.progress.paused ? " (paused)" : ""}</div>`;
  } else if ("error" in res) {
    body = `<div class="tt-pending">Failed: ${esc(res.error)}</div>`;
  } else if (!res.shell) {
    body = `<div class="tt-pending">The shooter has no gun of 20 mm or more that attacks armour</div>`;
  } else {
    body = resultBody(res, res.shell, state.kept.has(id));
  }
  const sbr = br(state.shooter);
  const d = shootable(id) && state.shooter ? br(id) - sbr : 0;
  const diff = state.shooter ? ` <span class="${d > 0 ? "up" : d < 0 ? "down" : ""}">(${d >= 0 ? "+" : ""}${d.toFixed(1)})</span>` : "";
  tip.innerHTML = `<div class="tt-head"><span class="tt-title">${esc(name(id))}</span>${shootable(id) ? `<span class="tt-br">BR ${br(id).toFixed(1)}${diff}</span>` : ""}</div>`
    + `<div class="tt-sub">${u ? `${esc(nation(u.country))}, ${esc(u.role)}${u.rank ? `, rank ${RANKS[u.rank - 1]}` : ""}` : ""}</div>`
    + (state.shooter && details ? `<div class="tt-shooter">${esc(name(state.shooter))}${id === state.shooter ? " (itself)" : ""}</div>` : "")
    + body;
  tipCard = el;
  tip.classList.toggle("full", details && !!res && "shell" in res);
  tip.hidden = false;
  highlightRound(res && !("error" in res) && res.shell ? res.shell.index : -1);
  const rect = el.getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = rect.right + 8, y = rect.top;
  if (x + w > innerWidth - 8) x = rect.left - w - 8;
  if (y + h > innerHeight - 8) y = innerHeight - h - 8;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
  tip.classList.toggle("pinned", pinned);
}
