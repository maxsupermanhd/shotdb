// The messages of the manager, the shown queue and its progress.
import * as store from "./store";
import { opens, setStatus } from "./folder";
import { pickerLabel } from "./picker";
import { roundsPanel } from "./rounds";
import { runKey, stored } from "./saved";
import { answer, edited, fillModel, legend, lines, model, run, showChoice, shownModel, tracer } from "./settings";
import { name, params, RANKS, roundName, shootable, state } from "./state";
import { clearTip, refreshTip, showTooltip, tipCard } from "./tooltips";
import { cards, centerShooter, label, markRuler, paint, shooterNation, showNation } from "./trees";
import { $, duration, message, save, setParts } from "./util";
import { manager, pool, setWorkers, tell } from "./workers";
import type { Choice, FromManager, SimResult } from "./types";

const SLOW = 60; // s left on the CPU after which the page offers WebGL2
let hasWebgl: boolean | undefined;

// Offers WebGL2 one time, in a CPU run that still takes long.
function offerWebgl(left: number) {
  if (state.tracer !== "" || left < SLOW || localStorage.getItem("shotdb.offered")) return;
  if (hasWebgl === undefined) {
    const gl = "OffscreenCanvas" in window ? new OffscreenCanvas(1, 1).getContext("webgl2") : null;
    hasWebgl = !!gl;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  if (!hasWebgl) return;
  save("shotdb.offered", "1");
  $("#offer-text").textContent = `The CPU needs about ${duration(left)} more. WebGL2 on the graphics card is much faster. A few results differ a little.`;
  $("#offer").hidden = false;
}

let pinned = false; // the hover parameter's tooltip is shown

export function onManager(msg: FromManager) {
  switch (msg.op) {
    case "samples": {
      const select = $<HTMLSelectElement>("#lines");
      select.replaceChildren(...msg.lines.map((n) => new Option(String(n))));
      const stored = Number(localStorage.getItem("shotdb.lines"));
      select.value = String(msg.lines.includes(stored) ? stored : msg.default);
      state.defaults = msg.options;
      state.limits = msg.limits;
      fillModel(shownModel());
      legend(shownModel());
      return;
    }
    case "opened":
      opens.get(msg.id)?.(msg);
      opens.delete(msg.id);
      return;
    case "error":
      return setStatus(msg.error, true);
    case "fatal":
      return managerFailed(msg.error);
    case "queue":
      return newQueue(msg);
  }
  if (msg.gen !== state.gen) return;
  switch (msg.op) {
    case "start":
      state.started.add(msg.target);
      cards.get(msg.target)?.forEach((el) => el.classList.add("running"));
      refreshTip();
      break;
    case "back":
      for (const id of msg.targets) {
        state.started.delete(id);
        cards.get(id)?.forEach((el) => el.classList.remove("running"));
      }
      refreshTip();
      break;
    case "result":
      state.started.delete(msg.target);
      if ("result" in msg) {
        state.restarts = 0;
        ends.push(performance.now());
        if (ends.length > ENDS) ends.shift();
        // errors are not kept: the next run tries again
        if (state.run) store.put(state.run, msg.target, JSON.stringify(msg.result), { shooter: name(state.shooter), round: roundName() }).catch((err) => console.warn(`cannot keep the result: ${message(err)}`));
        delete msg.result.each; // only the store needs it
      }
      state.results.set(msg.target, "result" in msg ? msg.result : { target: msg.target, error: msg.error });
      paint(msg.target);
      refreshTip(msg.target);
      break;
    case "progress": {
      const { op: _op, gen: _gen, ...p } = msg;
      if (p.paused !== state.progress.paused) ends = [];
      state.progress = p;
      progress();
      refreshTip();
      if (p.total && p.done >= p.total && !pinned) pinHover();
      break;
    }
  }
}

// The manager failed: the targets that it gave out get no result, so they fail here.
// The compute workers stop too, as their ports go to the failed manager. The next open starts new ones.
export function managerFailed(error: string) {
  if (state.managerDown) return;
  state.managerDown = true;
  manager.terminate();
  setWorkers(0);
  for (const resolve of opens.values()) resolve({ error: `The manager failed: ${error}` });
  opens.clear();
  setStatus(`The manager failed: ${error}. Open a folder to start it again.`, true);
  state.stopped = error;
  for (const id of state.started) {
    state.results.set(id, { target: id, error: `the manager failed: ${error}` });
    paint(id);
  }
  state.started.clear();
  progress();
  refreshTip(tipCard?.dataset.id);
}

// Moves a target that waits in the queue to the front. The other targets keep their order.
export function runNext(id: string) {
  const waits = (t: string) => !state.started.has(t) && !state.results.has(t);
  const i = state.queue.indexOf(id);
  if (i < 0 || !waits(id) || state.queue.find(waits) === id) return;
  state.queue.splice(i, 1);
  state.queue.unshift(id);
  tell({ op: "next", gen: state.gen, target: id });
}

const LAST_KEY = "shotdb.shooter"; // the shooter and the round of the last queue
type Last = { shooter: string; round: number; name: string };

// With new game data and no shooter, the page offers the shooter and the round of the last visit.
async function offerLast(gen: number) {
  let last: Last;
  try {
    last = JSON.parse(localStorage.getItem(LAST_KEY) ?? "{}");
  } catch {
    return;
  }
  if (!shootable(last.shooter)) return;
  const c = () => ({ ...edited(), shooter: last.shooter, round: last.round });
  let have = 0;
  try {
    have = (await stored(c())).size;
  } catch (err) {
    console.warn(`cannot read the kept results: ${message(err)}`);
  }
  if (gen !== state.gen || state.shooter) return;
  const button = document.createElement("button");
  button.className = "open-btn";
  button.textContent = `Continue with ${name(last.shooter)}${last.name ? `, only ${last.name}` : ""}${have ? ` (${have} saved)` : ""}`;
  button.addEventListener("click", () => run(c()));
  $("#shooter-info").append(button);
}

let prev: Choice | null = null; // the choice before the last change of shooter

function shooterInfo(note = "") {
  const s = state.game.get(state.shooter)!;
  const info = $("#shooter-info");
  setParts(info, [`${s.role}${s.rank ? `, rank ${RANKS[s.rank - 1]}` : ""}, BR ${s.br.toFixed(1)}`, note]);
  const back = prev;
  if (!back || back.shooter === state.shooter || !state.game.has(back.shooter)) return;
  const button = document.createElement("button");
  button.className = "back-btn";
  button.textContent = `Back to ${name(back.shooter)}`;
  button.title = "Shoot with the shooter before. Its saved results show at once.";
  button.addEventListener("click", () => run({ ...back, lines: lines(), opts: model(), tracer: tracer() }));
  info.append(button);
}

// A new queue of the manager: outwards from the shooter's BR, or none when no shooter is picked.
function newQueue(q: Extract<FromManager, { op: "queue" }>) {
  answer(false); // the question is about the old queue
  const moved = q.shooter !== state.shooter;
  if (state.shooter && q.shooter !== state.shooter) prev = { shooter: state.shooter, round: state.round, lines: state.lines, opts: state.opts!, tracer: state.tracer };
  state.gen = q.gen;
  state.shooter = q.shooter;
  state.round = q.round ?? -1;
  if (state.wanted && !q.shooter) state.wanted = null;
  state.lines = q.lines;
  state.opts = q.options;
  showChoice();
  legend(q.options);
  state.rounds = q.rounds ? { range: q.options.range, rounds: q.rounds } : null;
  state.queue = q.targets ?? [];
  if (q.source !== undefined) state.data = { source: q.source, version: q.version ?? "" };
  state.run = state.queue.length ? runKey(state as Choice) : "";
  state.started.clear();
  state.results.clear();
  state.kept.clear();
  state.progress = { done: 0, total: state.queue.length, running: 0, paused: false };
  state.stopped = "";
  ends = [];
  $("#offer").hidden = true;
  pinned = false;
  for (const els of cards.values()) {
    els.forEach((el) => {
      el.classList.remove("running", "done", "void");
      el.style.removeProperty("--bg");
      el.querySelector(".card-score")!.textContent = "";
      label(el);
      el.querySelectorAll<HTMLElement>(".card-views i").forEach((i) => i.style.removeProperty("background"));
      el.querySelector<HTMLElement>(".card-gain")!.hidden = true;
    });
  }
  document.querySelectorAll(".card.shooter").forEach((el) => el.classList.remove("shooter"));
  const input = $<HTMLInputElement>("#shooter");
  if (!state.shooter) {
    input.value = "";
    $("#shooter-info").textContent = "type a name or click any card to shoot with it";
    $("#trees").classList.add("idle");
    if (q.source !== undefined) void offerLast(q.gen);
  } else {
    save(LAST_KEY, JSON.stringify({ shooter: state.shooter, round: state.round, name: roundName() } satisfies Last));
    input.value = pickerLabel(state.shooter);
    // a long name makes the box wider, so that the name shows in full
    input.style.width = "";
    if (input.scrollWidth > input.clientWidth) input.style.width = `min(${input.offsetWidth + input.scrollWidth - input.clientWidth + 4}px, calc(100vw - 140px))`;
    shooterInfo(state.rounds && !state.rounds.rounds.length ? "no gun of 20 mm or more that attacks armour" : "");
    cards.get(state.shooter)?.forEach((el) => el.classList.add("shooter"));
    $("#trees").classList.remove("idle");
  }
  shooterNation();
  markRuler();
  roundsPanel();
  if (q.error) $("#rounds").textContent = `Cannot read the rounds: ${q.error}`;
  if (moved) centerShooter(); // the rounds change the height of the view
  progress();
  if (!tipCard) clearTip(); // the details of a round of the queue before
  refreshTip(tipCard?.dataset.id);
  if (state.queue.length) void fromStore(q.gen);
}

// Shows the results of queue gen that the store has, and starts the queue for the other targets.
async function fromStore(gen: number) {
  let have = new Map<string, SimResult>();
  try {
    await store.prune(state.run);
    have = await stored(state as Choice, state.rounds?.rounds);
  } catch (err) {
    console.warn(`cannot read the kept results: ${message(err)}`);
  }
  if (gen !== state.gen) return;
  for (const [id, r] of have) {
    delete r.each;
    state.results.set(id, r);
    state.kept.add(id);
    paint(id);
  }
  refreshTip(tipCard?.dataset.id);
  tell({ op: "go", gen, done: [...have.keys()] });
}

// Once the queue is done, the tooltip of the hover parameter's unit stays on.
function pinHover() {
  pinned = true;
  const pin = params.get("hover");
  const els = pin ? cards.get(pin) : undefined;
  if (!els) return;
  const u = state.game.get(pin!);
  if (state.view === "nation" && u) showNation(u.country, false);
  els[0].scrollIntoView({ block: "center", inline: "center" });
  showTooltip(els[0], true);
}

export function progress() {
  const { done, total, running, paused, at } = state.progress;
  // the wins of each round, also on the kept results, and the time of the results of this queue
  const wins: number[] = [];
  let ms = 0, n = 0;
  for (const [id, r] of state.results) {
    if ("error" in r || !r.shell) continue;
    wins[r.shell.index] = (wins[r.shell.index] ?? 0) + 1;
    if (state.kept.has(id)) continue;
    ms += r.ms;
    n++;
  }
  document.querySelectorAll<HTMLElement>("#rounds .round").forEach((el) => (el.querySelector(".r-wins")!.textContent = String(wins[Number(el.dataset.index)] ?? 0)));
  const stopped = state.stopped || (!pool.length && done < total ? state.tracerError && "the ray tracer does not start" || "all compute workers failed. Change the number of workers to start new ones." : "");
  const pause = $<HTMLButtonElement>("#pause");
  pause.disabled = done >= total;
  pause.hidden = !!stopped;
  pause.textContent = paused ? "Resume" : "Pause";
  pause.classList.toggle("paused", paused);
  $("#progress-fill").style.width = `${total ? (100 * done) / total : 0}%`;
  const text = $("#progress-text");
  if (stopped) {
    text.textContent = `Stopped: ${stopped}`;
    return;
  }
  if (!total) {
    text.textContent = "Pick a shooter to run the shots";
    return;
  }
  const left = done < total;
  const time = timeLeft();
  setParts(text, [
    `${done} / ${total}${left ? "" : " done"}`,
    state.kept.size ? `${state.kept.size} saved` : "",
    !left ? "" : paused ? `paused${running ? `, ${running} still running` : ""}` : at !== undefined ? `now at BR ${at.toFixed(1)}` : "",
    left && !paused && time !== undefined ? `about ${duration(time)} left` : "",
  ]);
  text.title = [
    n ? `${Math.round(ms / n)} ms for a target in one worker` : "",
    state.kept.size ? `${state.kept.size} results came from the results saved in this browser (valid for one day), the others ran now` : "",
  ].filter(Boolean).join("\n");
  if (!left) $("#offer").hidden = true;
  else if (!paused && time !== undefined) offerWebgl(time);
}

let ends: number[] = []; // the times of the newest results, for the time left
const ENDS = 60;

// The seconds left at the speed of the newest results, or undefined while there are too few.
function timeLeft() {
  const n = ends.length - 1;
  const { done, total } = state.progress;
  return n < 10 ? undefined : (ends[n] - ends[0]) / n * (total - done) / 1000;
}
