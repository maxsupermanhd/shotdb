// Tech trees and names from the opened game data, unit icons from the wiki's static content; shot results from the Go simulation.
// The manager worker (manager.wasm) reads the game files and runs the queue. It hands the targets to a pool of compute
// workers (compute.wasm) over MessagePorts. The page only draws and passes the user's actions to the manager.
import * as store from "./store";
import type { Card, Choice, ComputeFatal, Follow, FromManager, GameInfo, Grid, Limits, Options, Outcome, Plate, Progress, Rounds, Shell, SimResult, Source, TargetResult, ToManager, Tracer, Tree, Unit, View } from "./types";

// A hash of all that changes a result, which cmd/build puts in the bundle.
declare const BUILD_ID: string;

const RANKS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
const OUTCOMES: Outcome[] = ["kill", "pen", "shatter", "ricochet", "nonpen"];
const OUTCOME_LABEL: Record<Outcome, string> = { kill: "Kill", pen: "Pen, no kill", shatter: "Pen, core broke", ricochet: "Ricochet", nonpen: "No pen" };
const VIEW_WEIGHT = [0.5, 0.3, 0.2]; // front, side, rear, as sim.Views
const TILE_MIN = 8, TILE_MAX = 70; // TILE_MAX: the height of the unit pictures and the view bars

const params = new URLSearchParams(location.search);
const nationsParam = params.get("nations");
const TRACER_LABEL: Record<Tracer, string> = { "": "the CPU", webgl: "WebGL2", webgpu: "WebGPU" };
const state = {
  shooter: "", // none until the user picks one
  nations: nationsParam ? new Set(nationsParam.split(",")) : null as Set<string> | null, // null: all
  // "vertical": the shown trees side by side; "horizontal": each tree on its side, one under the other;
  // "compact": the vertical view with small square tiles; "nation": one tree
  view: firstView(),
  nation: params.get("nation") ?? localStorage.getItem("shotdb.nation") ?? "",
  game: new Map<string, Unit>(), // from the opened game data
  results: new Map<string, TargetResult>(),
  kept: new Set<string>(), // the results that came from the store
  rounds: null as Rounds | null, // of the shooter
  round: -1, // the only round to fire, or -1 for the best of all
  lines: 0, // shot lines a round on each target, in the shown queue
  opts: null as Options | null, // the model of the shown queue
  tracer: firstTracer(), // of the compute workers
  queue: [] as string[], // in the manager's order
  started: new Set<string>(), // targets that a compute worker holds
  gen: 0, // the manager's queue; messages of other queues are dropped
  run: "", // the key of the queue's results in the store, "" when they are not kept
  data: { source: "", version: "" }, // of the game data of the queue
  progress: { done: 0, total: 0, running: 0, paused: false } as Progress,
  stopped: "", // why the queue stopped, when the manager failed
};

type TreeView = "vertical" | "horizontal" | "compact" | "nation";
// The vertical view had the name "all" before.
function firstView(): TreeView {
  const v = params.get("view") ?? localStorage.getItem("shotdb.view");
  if (v === "horizontal" || v === "compact" || v === "nation") return v;
  // Compact was a toggle of its own before, on top of the view of all trees.
  return !params.has("view") && localStorage.getItem("shotdb.compact") === "1" ? "compact" : "vertical";
}

function firstTracer(): Tracer {
  const t = localStorage.getItem("shotdb.tracer");
  return t === "webgl" || t === "webgpu" ? t : "";
}

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
// WT font glyphs (origin and event markers) that a normal font cannot draw
const clean = (name: string) => name.replace(/[␀-◿-]/g, "").trim();
// Some event units have no name in the game files: us_m551_football gives "M551 Football".
const nameOf = (u: Unit) => u.name !== u.id ? clean(u.name)
  : u.id.replace(/^[a-z]+_/, "").split("_").map((w) => (/\d/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
// localStorage can refuse a value, for example when it is full or turned off. The setting then holds only for this visit.
function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    console.warn(`cannot keep ${key}: ${message(err)}`);
  }
}
const MODEL_KEY = "shotdb.model"; // the model settings that differ from the defaults
let defaults: Options | null = null; // the model of the manager, from "samples"
function savedModel(): Partial<Options> {
  try {
    return JSON.parse(localStorage.getItem(MODEL_KEY) ?? "{}");
  } catch {
    return {};
  }
}

let manager: Worker;
let managerDown = false;
const tell = (msg: ToManager, transfer: Transferable[] = []) => manager.postMessage(msg, transfer);
// speed: targets that a compute worker holds at once, one runs and the others wait; the manager keeps 2 for a bad value.
// On the GPU path a worker runs 2 at once.
const hold = () => Number(params.get("speed") ?? (state.tracer ? 3 : 2));
// A new manager has no game data and no compute workers.
function startManager() {
  managerDown = false;
  manager = new Worker(new URL("./manager.js", import.meta.url), { type: "module" });
  manager.onmessage = ({ data }: MessageEvent<string>) => onManager(JSON.parse(data));
  manager.onerror = (e) => managerFailed(e.message || "the manager did not load");
  tell({ op: "hold", n: hold() });
  // The choice before a failure goes to the new manager: it keeps it for the next open.
  // The manager keeps its default for a count that it does not have.
  const c = wanted ?? state;
  tell({ op: "run", shooter: c.shooter, round: c.round, lines: c.lines || Number(localStorage.getItem("shotdb.lines")), options: JSON.stringify(c.opts ?? savedModel()) });
}

// Each compute worker keeps the tables, the shooter and the target that it runs, and nothing more.
type Peer = { id: number; worker: Worker; wasm: Promise<WebAssembly.Module> };
const pool: Peer[] = [];
let computeWasm: Promise<WebAssembly.Module> | undefined; // compiled once: each compile takes 12 MB
let peerId = 0;
// A failed worker gets a new one, but only RESTARTS times in a row with no good result between.
const RESTARTS = 3;
let restarts = 0;
let tracerError = ""; // why the ray tracer of the newest workers did not start
const cores = navigator.hardwareConcurrency || 2;

let trees: Tree[] = [];
const cards = new Map<string, HTMLElement[]>(); // unit id -> card elements
// Icons load when a card comes near the view.
const icons = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    icons.unobserve(e.target);
    loadIcon(e.target as HTMLElement);
  }
}, { root: $("#trees").parentElement, rootMargin: "400px" });

// Default: half of the cores, at most 8.
function setupWorkers() {
  const select = $<HTMLSelectElement>("#workers");
  for (let n = 1; n <= cores; n++) select.add(new Option(String(n)));
  const stored = Number(localStorage.getItem("shotdb.workers"));
  select.value = String(stored >= 1 && stored <= cores ? stored : Math.min(8, Math.max(1, Math.floor(cores / 2))));
  select.addEventListener("change", () => {
    save("shotdb.workers", select.value);
    restarts = 0;
    setWorkers(Number(select.value));
  });
  setWorkers(Number(select.value));
}

// The manager gives the counts in its first message, "samples". A change starts the queue of the shooter again.
function setupLines() {
  const select = $<HTMLSelectElement>("#lines");
  select.addEventListener("change", () => {
    ask();
  });
}

// A change starts the queue of the shooter again with new compute workers.
function setupTracer() {
  const select = $<HTMLSelectElement>("#tracer");
  select.value = state.tracer;
  select.addEventListener("change", () => {
    webgpuNote();
    ask();
  });
  $("#offer-yes").addEventListener("click", () => {
    $("#offer").hidden = true;
    select.value = "webgl";
    run(edited());
  });
  $("#use-cpu").addEventListener("click", () => {
    const c = edited();
    answer(false);
    run({ ...c, tracer: "" });
  });
  $("#offer-no").addEventListener("click", () => ($("#offer").hidden = true));
  webgpuNote();
}

function webgpuNote() {
  $("#webgpu-note").hidden = tracer() !== "webgpu" || !!tracerError; // the error tells the same
}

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

// Asks for the queue of the settings as they are now.
function ask(slot = "#confirm-slot") {
  if (!badFields().length) return void choose(edited(), "", slot);
  // the question would be about the settings before
  if (asking) hideQuestion();
}

let limits: Limits | null = null; // from the first message of the manager
const UNITS: Record<keyof Limits, string> = { range: "m", window: "s", seatChange: "s" };

// The number boxes with a value out of the limits. Each shows its limits.
function badFields() {
  if (!limits) return [];
  return (Object.keys(UNITS) as (keyof Limits)[]).filter((k) => {
    const el = field(k) as HTMLInputElement;
    const [min, max] = limits![k];
    // an empty seat change is the game's value; text that is no number gives an empty value too
    const empty = el.value.trim() === "" && !(k === "seatChange" && !el.validity.badInput);
    const bad = empty || Number(el.value) < min || Number(el.value) > max;
    el.toggleAttribute("aria-invalid", bad);
    let note = el.parentElement!.querySelector<HTMLElement>(".limits");
    if (!note) {
      note = document.createElement("span");
      note.className = "limits";
      note.setAttribute("role", "alert");
      el.parentElement!.append(note);
    }
    note.textContent = bad ? `${min} to ${max} ${UNITS[k]}` : "";
    return bad;
  });
}

// The model settings. A change starts the queue of the shooter again, as a change of Shots does.
function setupModel() {
  $("#model").addEventListener("change", () => {
    modelState(model());
    ask("#model-slot");
  });
  $("#model").addEventListener("input", badFields);
  $("#model-reset").addEventListener("click", () => {
    if (!defaults) return;
    fillModel(defaults);
    ask("#model-slot");
  });
}

const modelFields = () => document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("#model [data-opt]");
const field = (k: keyof Options) => $<HTMLInputElement | HTMLSelectElement>(`#model [data-opt="${k}"]`);
// the model of the shown queue, or before the first queue the kept one
const shownModel = (): Options => state.opts ?? { ...defaults!, ...savedModel() };
// Puts Shots, the ray tracer and the model of c, or of the shown queue, in the settings.
function showChoice(c: Pick<Choice, "lines" | "tracer" | "opts"> = { ...state, opts: shownModel() }) {
  if (c.lines) $<HTMLSelectElement>("#lines").value = String(c.lines);
  $<HTMLSelectElement>("#tracer").value = c.tracer;
  webgpuNote();
  fillModel(c.opts);
}

// The model in the settings, in the key order of the defaults. A number out of its limits does not count.
function model(): Options {
  const o: Record<string, boolean | number> = { ...(defaults ?? shownModel()) };
  const bad: (keyof Options)[] = badFields();
  for (const el of modelFields()) {
    const k = el.dataset.opt as keyof Options;
    if (el instanceof HTMLSelectElement) o[k] = el.value === "1";
    else if (el.type === "checkbox") o[k] = el.checked;
    else if (bad.includes(k)) o[k] = shownModel()[k];
    else o[k] = el.value.trim() === "" ? -1 : Number(el.value); // only the seat change can be empty
  }
  return o as unknown as Options;
}

function fillModel(o: Options) {
  for (const el of modelFields()) {
    const v = o[el.dataset.opt as keyof Options];
    if (el instanceof HTMLSelectElement) el.value = v ? "1" : "0";
    else if (el.type === "checkbox") el.checked = v as boolean;
    else el.value = typeof v === "number" && v >= 0 ? String(v) : "";
  }
  modelState(o);
  badFields();
}

// A setting that has no effect with the other settings is off.
function modelState(o: Options) {
  field("window").disabled = !o.followUps;
  field("stock").disabled = field("lastRound").disabled = !o.followUps && !o.returnFire;
  field("seatChange").disabled = field("override").disabled = field("drives").disabled = !o.returnFire;
}

// What the cards and the hover box show.
function setupCards() {
  const scores = $<HTMLInputElement>("#scores"), box = $<HTMLInputElement>("#details");
  const show = () => document.body.classList.toggle("scores", scores.checked);
  scores.checked = localStorage.getItem("shotdb.scores") === "1";
  scores.addEventListener("change", () => {
    save("shotdb.scores", scores.checked ? "1" : "0");
    show();
  });
  show();
  box.checked = details;
  box.addEventListener("change", () => setDetails(box.checked));
  $(".legend").title = FORMULA;
}

// The legend of the gain bar shows the gains of the shown queue.
function legend(o: Options) {
  $("#legend-follow").hidden = !o.followUps;
  $("#legend-pairs").hidden = !o.pairs;
  $(".legend-gain").hidden = !o.followUps && !o.pairs;
}

// Only the settings that differ from the defaults are kept, so that a new default reaches them.
function run(c: Choice) {
  choices++;
  wanted = c;
  if (c.lines) save("shotdb.lines", String(c.lines));
  const changed = Object.entries(c.opts).filter(([k, v]) => !defaults || defaults[k as keyof Options] !== v);
  save(MODEL_KEY, JSON.stringify(Object.fromEntries(changed)));
  tell({ op: "run", shooter: c.shooter, round: c.round, lines: c.lines, options: JSON.stringify(c.opts) });
  save("shotdb.tracer", c.tracer);
  if (c.tracer === state.tracer) return;
  // This comes after "run", so that the new workers get no target of the old queue.
  state.tracer = c.tracer;
  if (managerDown) return; // the next open starts the workers
  setWorkers(0);
  gpuWorker?.terminate();
  gpuWorker = undefined;
  restarts = 0;
  tell({ op: "hold", n: hold() });
  setWorkers(Number($<HTMLSelectElement>("#workers").value));
}
// The shooter and the round of the open question, or of the last run, with the settings as they are now.
// The queue of the last run can still be on its way from the manager.
function edited(): Choice {
  const { shooter, round } = asking?.c ?? wanted ?? state;
  return { shooter, round, lines: lines(), opts: model(), tracer: tracer() };
}
// the count in the Shots box
const lines = () => Number($<HTMLSelectElement>("#lines").value) || state.lines;
const tracer = () => $<HTMLSelectElement>("#tracer").value as Tracer;

let gpuWorker: Worker | undefined; // the WebGPU worker, which serves all compute workers

// A port to the WebGPU worker for compute worker id.
function gpuPort(id: number): MessagePort {
  if (!gpuWorker) {
    const w = (gpuWorker = new Worker(new URL("./gpu.js", import.meta.url), { type: "module" }));
    w.onerror = (e) => {
      e.preventDefault();
      if (gpuWorker === w) gpuWorker = undefined;
      w.terminate();
      // The compute workers wait for answers that do not come. Their targets did not cause the failure, so they go back in the queue.
      failed([...pool], { op: "fatal", error: `webgpu: ${e.message || "the worker did not load"}` });
    };
  }
  const { port1, port2 } = new MessageChannel();
  gpuWorker.postMessage({ id, port: port1 }, [port1]);
  return port2;
}

// Shows why the ray tracer did not start. The open settings make the rest of the page inert, so there it stands in the settings.
function tracerFail() {
  const box = $("#tracer-fail");
  if ($<HTMLDialogElement>("#settings").open) $("#tracer-slot").append(box);
  else $(".subbar").prepend(box);
  $("#tracer-fail-text").textContent = tracerError;
  box.hidden = !tracerError;
  webgpuNote();
}

// The workers peers failed together, for one reason. This counts as one failure.
function failed(peers: Peer[], { error, shots, tracer }: ComputeFatal) {
  const gone = peers.filter((p) => pool.includes(p));
  if (!gone.length) return;
  for (const p of gone) {
    pool.splice(pool.indexOf(p), 1);
    p.worker.terminate();
    gpuWorker?.postMessage({ id: p.id });
    tell({ op: "failed", id: p.id, error, shots: shots ?? [] });
  }
  if (tracer) {
    tracerError = `${TRACER_LABEL[state.tracer]} does not start: ${error}.`
      + (state.tracer === "webgpu" ? " In Firefox, set dom.webgpu.enabled to true in about:config and reload the page, or use the CPU." : "");
    tracerFail();
  } else {
    const what = gone.length === 1 ? "A compute worker failed" : `${gone.length} compute workers failed`;
    if (restarts < RESTARTS) {
      restarts++;
      setWorkers(Number($<HTMLSelectElement>("#workers").value));
      setStatus(`${what}: ${error}. ${gone.length === 1 ? "A new one" : "New ones"} started.`, true);
    } else {
      setStatus(`${what}: ${error}. This was failure ${RESTARTS + 1} in a row, so no new one started. ${pool.length} left.`, true);
    }
  }
  progress();
}

// A dropped worker stops at once: the manager puts its targets back in the queue.
function setWorkers(n: number) {
  while (pool.length > n) {
    const peer = pool.pop()!;
    tell({ op: "drop", id: peer.id });
    peer.worker.terminate();
    gpuWorker?.postMessage({ id: peer.id });
  }
  if (pool.length < n && tracerError) {
    tracerError = "";
    tracerFail();
  }
  while (pool.length < n) {
    const id = ++peerId;
    const worker = new Worker(new URL("./compute.js", import.meta.url), { type: "module" });
    const { port1, port2 } = new MessageChannel();
    const toGpu = state.tracer === "webgpu" ? [gpuPort(id)] : [];
    tell({ op: "worker", id, port: port1 }, [port1]);
    const wasm = (computeWasm ??= WebAssembly.compileStreaming(fetch(new URL("./compute.wasm", import.meta.url))));
    const peer = { id, worker, wasm };
    worker.onerror = (e) => {
      e.preventDefault();
      failed([peer], { op: "fatal", error: e.message || "the worker did not load" });
    };
    worker.onmessage = ({ data }: MessageEvent<ComputeFatal>) => failed([peer], data);
    pool.push(peer);
    const gpu = state.tracer;
    wasm.then((module) => worker.postMessage({ wasm: module, port: port2, gpu, gpuPort: toGpu[0] }, [port2, ...toGpu]), (err) => {
      if (computeWasm === wasm) computeWasm = undefined;
      failed(pool.filter((p) => p.wasm === wasm), { op: "fatal", error: `compute.wasm: ${message(err)}` });
    });
  }
}

type Opened = { info?: GameInfo; error?: string };
let openSeq = 0; // the id of the newest open
const opens = new Map<number, (r: Opened) => void>(); // open id -> its resolve
// The data of an older open that the manager holds while a newer open loads. The page shows it when the newer open fails.
let held: { info: GameInfo; src: Source; label: string } | null = null;
let shown: { src: Source; label: string } | null = null; // the source of the trees on the page
let pinned = false; // the hover parameter's tooltip is shown

function onManager(msg: FromManager) {
  switch (msg.op) {
    case "samples": {
      const select = $<HTMLSelectElement>("#lines");
      select.replaceChildren(...msg.lines.map((n) => new Option(String(n))));
      const stored = Number(localStorage.getItem("shotdb.lines"));
      select.value = String(msg.lines.includes(stored) ? stored : msg.default);
      defaults = msg.options;
      limits = msg.limits;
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
        restarts = 0;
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
function managerFailed(error: string) {
  if (managerDown) return;
  managerDown = true;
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
function runNext(id: string) {
  const waits = (t: string) => !state.started.has(t) && !state.results.has(t);
  const i = state.queue.indexOf(id);
  if (i < 0 || !waits(id) || state.queue.find(waits) === id) return;
  state.queue.splice(i, 1);
  state.queue.unshift(id);
  tell({ op: "next", gen: state.gen, target: id });
}

function setupTrees() {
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
    if ((e.target as Element).closest("#rounds-toggle")) {
      roundsOpen = !roundsOpen;
      save("shotdb.rounds", roundsOpen ? "1" : "0");
      roundsPanel();
      progress();
      return $("#rounds-toggle").focus();
    }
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

function render() {
  const main = $("#trees");
  const nav = $("#nations");
  clearTip();
  main.replaceChildren();
  nav.replaceChildren();
  cards.clear();
  icons.disconnect();
  for (const tree of trees) {
    const chip = document.createElement("button");
    chip.className = "chip";
    chip.textContent = tree.name;
    chip.dataset.country = tree.country;
    chip.addEventListener("click", () => {
      if (state.view === "nation") return showNation(tree.country);
      state.nations ??= new Set(trees.map((t) => t.country));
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
  const ranks = [...new Set(trees.flatMap((t) => t.ranks.map((r) => r.n)))].sort((a, b) => a - b);
  if (!ranks.length) return;
  const col = new Map(ranks.map((n, i) => [n, i + 2]));
  const places = (g: Grid) => (g.rows ?? []).map((row) => Math.max(0, ...row.map((cell) => cell?.length ?? 0)));
  const width = (g: Grid) => places(g).reduce((a, p) => a + p * SLOT, 0) - 4;
  const rankW = new Map<number, number>();
  for (const tree of trees) {
    for (const r of tree.ranks) rankW.set(r.n, Math.max(rankW.get(r.n) ?? 0, width(r.research), width(r.premium)));
  }
  main.style.setProperty("--hcols", `${NAME_W}px ${ranks.map((n) => `${rankW.get(n)}px`).join(" ")}`);
  main.style.setProperty("--rank-gap", `${RANK_GAP}px`);

  const ruler = document.createElement("div");
  ruler.className = "h-ruler";
  ruler.innerHTML = `<div class="h-corner">Rank</div>` + ranks.map((n) => `<div class="h-rank" data-rank="${n}">Rank ${RANKS[n - 1]}</div>`).join("");
  main.append(ruler);
  for (const tree of trees) {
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

function markRuler() {
  const rank = state.game.get(state.shooter)?.rank;
  document.querySelectorAll<HTMLElement>(".h-rank").forEach((el) => el.classList.toggle("at", Number(el.dataset.rank) === rank));
}

// Scrolls to the shooter's card, unless it is in view already. The horizontal view also goes to the shooter's rank
// column. When that column is wider than the view, the card goes to the middle of the view, or the column start comes
// to the left when the shooter's nation is hidden. The nation view changes to the shooter's nation.
function centerShooter() {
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
function label(el: HTMLElement) {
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
  if (one && trees.length && !trees.some((t) => t.country === state.nation)) state.nation = trees[0].country;
  document.body.classList.toggle("one-nation", one);
  document.body.classList.toggle("compact", state.view === "compact");
  document.body.classList.toggle("horizontal", state.view === "horizontal");
  document.querySelectorAll<HTMLElement>(".view-ctl .chip").forEach((b) => {
    b.classList.toggle("on", b.dataset.view === state.view);
    b.setAttribute("aria-pressed", String(b.dataset.view === state.view));
  });
  let col = 0;
  for (const tree of trees) {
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
function shooterNation() {
  const country = state.game.get(state.shooter)?.country;
  document.querySelectorAll<HTMLElement>("#nations .chip").forEach((chip) => {
    const mark = chip.dataset.country === country;
    chip.classList.toggle("shooter-nation", mark);
    chip.title = mark ? "The nation of the shooter" : "";
  });
}

const still = matchMedia("(prefers-reduced-motion: reduce)");
const SIDE_MIN = 56; // px; under this, the side controls go into the line of nation chips

// the nation at step steps from the shown one, around the end of the list
function neighbour(step: number) {
  const i = trees.findIndex((t) => t.country === state.nation);
  return trees[(i + step + trees.length) % trees.length];
}

// Shows the tree of country in the nation view. The new tree slides in from the side of its chip,
// or from the side of the step (-1 or 1), unless the user asks for reduced motion.
function showNation(country: string, slide = true, step = 0) {
  const from = trees.findIndex((t) => t.country === state.nation);
  const to = trees.findIndex((t) => t.country === country);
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
  const one = state.view === "nation" && trees.length > 1;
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

const typing = (e: Event) => e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;

// Vertical, Horizontal, Compact or one nation; in the nation view the left and right arrow keys change the nation.
function setupView() {
  const set = (view: TreeView) => {
    if (view === state.view) return;
    if (view === "nation") state.nation = state.game.get(state.shooter)?.country ?? trees[0]?.country ?? "";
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
    if (state.view !== "nation" || !trees.length || asking || $<HTMLDialogElement>("#settings").open || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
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

function setupPicker() {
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
function fillPicker() {
  const ids = [...cards.keys()].filter(shootable);
  ids.sort((a, b) => name(a).localeCompare(name(b)));
  const base = (id: string) => `${name(id)} (${nation(state.game.get(id)!.country)}, ${br(id).toFixed(1)}`;
  const premium = new Set(trees.flatMap((t) => t.ranks.flatMap((r) => (r.premium.rows ?? []).flat().flatMap((cell) => cell?.map((c) => c.id) ?? []))));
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

let saved: FileSystemDirectoryHandle | null = null; // the remembered folder
// The tooltip of the open button, only in the settings: on the start page the text above the button says it.
let openTip = "The War Thunder install folder (with aces.vromfs.bin) or an unpacked datamine (with aces.vromfs.bin_u)";

function setupOpen() {
  if (!window.showDirectoryPicker) {
    // Firefox: a dropped folder or a folder input. Both give File objects that the page reads in the browser.
    // The input exists only here, so that browsers with the File System Access API never use it.
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.hidden = true;
    document.body.append(input);
    openTip = "The War Thunder install folder (with aces.vromfs.bin). The browser can call this an upload, "
      + "but the page reads the files on this computer and sends nothing.";
    $("#open").addEventListener("click", () => input.click());
    input.addEventListener("change", async () => {
      const list = [...input.files ?? []];
      input.value = ""; // else the same folder picked again gives no change event
      if (!list.length) return setStatus("The folder has no files: pick the War Thunder install folder", true);
      const root = list[0].webkitRelativePath.split("/")[0];
      const seq = ++readSeq;
      setStatus(`Reading ${root}…`);
      const files = new Map<string, File>();
      for (let i = 0; i < list.length; i++) {
        // An install has thousands of files: give the page time to draw between batches.
        if (i % 2000 === 1999) await new Promise((ok) => setTimeout(ok));
        const path = list[i].webkitRelativePath.slice(root.length + 1);
        const dir = path.slice(0, path.lastIndexOf("/") + 1);
        if (INSTALL_FILES.includes(path) || (dir === `${TANKS}/` && path.endsWith(".grp"))) files.set(path, list[i]);
      }
      await openFiles(seq, files, root);
    });
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    let clear = 0;
    addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      document.body.classList.add("dropping");
      // dragover comes all the time while the folder is over the page, also when it does not move
      clearTimeout(clear);
      clear = setTimeout(() => document.body.classList.remove("dropping"), 500);
    });
    addEventListener("drop", async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      document.body.classList.remove("dropping");
      const entry = e.dataTransfer?.items[0]?.webkitGetAsEntry();
      if (!entry?.isDirectory) return setStatus("Drop the War Thunder install folder", true);
      const seq = ++readSeq;
      let files: Map<string, File>;
      try {
        setStatus(`Reading ${entry.name}…`);
        files = await installFiles(entry as FileSystemDirectoryEntry);
      } catch (err) {
        if (seq === readSeq) setStatus(`Cannot read ${entry.name}: ${message(err)}`, true);
        return;
      }
      await openFiles(seq, files, entry.name);
    });
    const firefox = /Firefox\//.test(navigator.userAgent);
    $("#start-text").textContent = "Drag the install folder (the one with aces.vromfs.bin) from the file manager onto this page. "
      + "The page reads the files here and sends nothing. "
      + `${firefox ? "Firefox" : "This browser"} does not let the page keep access to the folder, so drop it again on each visit.`;
    $("#drop").hidden = $("#drop-note").hidden = false;
    $("#drop-note").textContent = `The button is slow${firefox ? " and can freeze Firefox for a time" : ""}: the browser first lists all files of the game, and it calls this an upload.`;
    $("#open").textContent = "Pick the folder (slow)";
    $("#open").classList.add("small");
    return;
  }
  $("#open").addEventListener("click", async () => {
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await window.showDirectoryPicker!({ id: "wt-data", mode: "read" });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) setStatus(message(err), true);
      return;
    }
    if (await openSource({ kind: "handle", handle }, handle.name)) remember(handle);
  });
  $("#reopen").addEventListener("click", async () => {
    if (!saved) return;
    let perm: PermissionState;
    try {
      perm = await saved.requestPermission({ mode: "read" });
    } catch (err) {
      setStatus(message(err), true);
      return;
    }
    if (perm !== "granted") return setStatus(`No read access to ${saved.name}`, true);
    showSaved(false);
    openSource({ kind: "handle", handle: saved }, saved.name);
  });
  $("#forget").addEventListener("click", () => {
    if (!$("#reopen").hidden) setStatus(""); // the access prompt is for the forgotten folder
    remember(null);
  });
  restore();
}

// The files of an install that the simulation reads, with the model packs TANKS/*.grp. A File reads nothing until asked.
const INSTALL_FILES = ["aces.vromfs.bin", "char.vromfs.bin", "lang.vromfs.bin", "warthunder.yup"];
const TANKS = "content/base/res/tanks";
let readSeq = 0; // the newest dropped or picked folder; an older one that is still read is dropped

// Opens the files of a dropped or picked install folder, if no newer folder came while they were read.
async function openFiles(seq: number, files: Map<string, File>, label: string) {
  if (seq !== readSeq) return;
  if (!files.has("aces.vromfs.bin")) {
    return setStatus(`${label} has no aces.vromfs.bin: pick the War Thunder install folder`, true);
  }
  await openSource({ kind: "files", files }, label);
}

async function installFiles(root: FileSystemDirectoryEntry) {
  const files = new Map<string, File>();
  const add = async (path: string, entry: FileSystemEntry) => {
    files.set(path, await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)));
  };
  const child = (path: string, dir: boolean) => new Promise<FileSystemEntry | null>((ok, fail) => {
    const done = (err: DOMException) => (err.name === "NotFoundError" ? ok(null) : fail(err));
    if (dir) root.getDirectory(path, {}, ok, done);
    else root.getFile(path, {}, ok, done);
  });
  for (const path of INSTALL_FILES) {
    const entry = await child(path, false);
    if (entry) await add(path, entry);
  }
  const dir = await child(TANKS, true);
  if (dir) {
    const reader = (dir as FileSystemDirectoryEntry).createReader();
    // readEntries gives one batch per call and an empty batch at the end
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      await Promise.all(batch.filter((e) => e.isFile && e.name.endsWith(".grp")).map((e) => add(`${TANKS}/${e.name}`, e)));
    }
  }
  return files;
}

async function restore() {
  let handle: FileSystemDirectoryHandle | undefined;
  try {
    handle = await store.folder("get");
  } catch (err) {
    return setStatus(`Cannot read the remembered folder: ${message(err)}`, true);
  }
  if (handle === undefined) return;
  let perm: PermissionState;
  try {
    perm = await handle.queryPermission({ mode: "read" });
    if (perm === "granted") await handle.keys().next(); // throws when the folder is gone
  } catch (err) {
    console.warn(`remembered folder dropped: ${message(err)}`);
    return remember(null);
  }
  saved = handle;
  if (perm === "granted") {
    showSaved(false);
    openSource({ kind: "handle", handle }, handle.name);
    return;
  }
  showSaved(true);
  setStatus("The browser asks for read access again.");
}

async function remember(handle: FileSystemDirectoryHandle | null) {
  saved = handle;
  showSaved(false);
  try {
    await (handle ? store.folder("put", handle) : store.folder("delete"));
  } catch (err) {
    setStatus(`Cannot remember the folder: ${message(err)}`, true);
  }
}

function showSaved(prompt: boolean) {
  $("#open").textContent = saved ? "Choose another" : "Open game folder";
  $("#forget").hidden = !saved;
  $("#reopen").hidden = !prompt;
  if (prompt && saved) $("#reopen").textContent = `Reopen ${saved.name}`;
}

async function openSource(src: Source, label: string) {
  if (managerDown) {
    startManager();
    setWorkers(Number($<HTMLSelectElement>("#workers").value));
    restarts = 0;
    // The new manager loads the shown data first: when src fails, it holds the data of the trees on the page.
    if (shown) void openSource(shown.src, shown.label);
  }
  const open = $<HTMLButtonElement>("#open");
  const id = ++openSeq;
  open.disabled = true;
  setStatus(`Loading ${label}…`);
  const { info, error } = await new Promise<Opened>((resolve) => {
    opens.set(id, resolve);
    tell({ op: "open", id, source: src });
  });
  // The manager runs the opens in order. Only the newest open shows its data, or the held data when it fails.
  if (id !== openSeq) {
    if (info) held = { info, src, label };
    return false;
  }
  open.disabled = false;
  const data = info ? { info, src, label } : held;
  held = null;
  if (data) {
    state.game = new Map(data.info.units.map((u) => [u.id, { ...u, name: nameOf(u) }]));
    trees = data.info.trees;
    render();
    fillPicker();
    shown = { src: data.src, label: data.label };
    const inTree = [...cards.keys()].filter((id) => state.game.has(id)).length;
    const summary = $("#data-summary");
    summary.textContent = `Game data: ${data.label}, ${data.info.source}${data.info.version ? ` ${data.info.version}` : ""}, ${inTree} vehicles`;
    summary.hidden = false;
    $<HTMLInputElement>(`#model [data-opt="seatChange"]`).placeholder = String(+data.info.seatChange.toFixed(2));
  }
  folderMode();
  if (!info) {
    setStatus(error!, true);
    return false;
  }
  setStatus("");
  return true; // the manager keeps the shooter that the user picked before, if the new data has it
}

// With game data on the page, the status is in the settings. So an error also shows under the header,
// and the cog gets a mark until the user hides the message.
function setStatus(text: string, error = false) {
  const el = $("#data-status");
  el.textContent = text;
  el.classList.toggle("error", error);
  $("#notice-text").textContent = text;
  showNotice(error && !!shown);
}

function showNotice(on: boolean) {
  $("#notice").hidden = !on;
  $("#cog").classList.toggle("alert", on);
}

// Before the first good open, and while no open has given data, the folder controls stand in the
// middle of the page. Once the page shows game data, they go into the settings.
function folderMode() {
  $(shown ? "#folder-slot" : "#start").append($("#folder"));
  $("#start").hidden = !!shown;
  $("#folder-away").hidden = !!shown;
  $("#open").title = shown ? openTip : "";
}

function name(id: string) {
  return state.game.get(id)?.name ?? id;
}

function nation(country: string) {
  return trees.find((t) => t.country === country)?.name ?? country;
}

function pickerLabel(id: string) {
  return picks.find((p) => p.id === id)?.label ?? name(id);
}

// RB battle rating; NaN when the unit is not in the game data
function br(id: string) {
  return state.game.get(id)?.br ?? NaN;
}

function shootable(id: string) {
  return state.game.has(id);
}

// The search box is a clear pick, so it runs with no question. A new shooter fires the best of all rounds.
function selectShooter(id: string) {
  run({ shooter: id, round: id === state.shooter ? state.round : -1, lines: lines(), opts: model(), tracer: tracer() });
}

// The choice in the confirm bar. In the open settings the bar stands in slot, and the focus goes back to back.
let asking: { c: Choice; slot: string; back: HTMLElement | null } | null = null;
let wanted: Choice | null = null; // the last choice that ran
let choices = 0; // a choice that still reads the store ends when a newer one comes

// Runs choice c. When the queue still has work and the store does not have all results of c, the confirm bar
// asks first. The settings show the choice that Run starts: a new question replaces the old one, and its choice
// holds the changes of the old one. Cancel puts the settings back to the shown queue.
async function choose(c: Choice, question = "", slot = "#confirm-slot") {
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const busy = () => state.shooter !== "" && state.progress.done < state.progress.total && !state.stopped && pool.length > 0;
  if (!busy()) return run(c);
  const n = ++choices;
  // the settings went back to those of the queue that runs
  if (!question && JSON.stringify(c) === JSON.stringify(wanted)) return hideQuestion();
  let have = 0;
  try {
    have = (await stored(c)).size;
  } catch (err) {
    console.warn(`cannot read the kept results: ${message(err)}`);
  }
  if (n !== choices) return;
  if (!busy() || have >= state.queue.length) return run(c);
  asking = { c, slot, back };
  showChoice(c); // a queue that came in the meantime put its own settings there
  const { done, total } = state.progress;
  const from = wanted ?? state;
  // without a question of its own, a change of the settings can come on top of an open question about a shooter or a round
  const main = question || (c.shooter !== from.shooter ? `Shoot with ${name(c.shooter)}?` : c.round !== from.round ? "Fire the other choice of rounds?" : "");
  const changes = changeText(c);
  $("#confirm-text").textContent = `${main}${main && changes ? " " : ""}${changes ? `Run with ${changes}?` : ""} The queue of ${name(state.shooter)} stops at ${done} / ${total}; its results stay saved.`
    + (have ? ` ${have} of the new results are saved already.` : "");
  placeConfirm();
  $("#confirm").hidden = false;
  $("#confirm-run").focus();
}

// The open settings make the rest of the page inert, so there the bar stands in the settings.
function placeConfirm() {
  const bar = $("#confirm");
  const inside = $<HTMLDialogElement>("#settings").open;
  (inside ? $(asking?.slot ?? "#confirm-slot") : document.body).append(bar);
  bar.classList.toggle("inline", inside);
  bar.style.top = inside ? "" : `${$("main.trees").getBoundingClientRect().top + 8}px`;
}

function answer(yes: boolean) {
  const a = asking;
  hideQuestion();
  if (!a) return;
  yes ? run(a.c) : showChoice();
}

function hideQuestion() {
  const a = asking;
  asking = null;
  const bar = $("#confirm");
  // the hidden bar cannot keep the focus, so it goes back to the control that asked
  if (bar.contains(document.activeElement)) (a?.back ?? $("#lines")).focus({ preventScroll: true });
  bar.hidden = true;
}

function setupSettings() {
  const dialog = $<HTMLDialogElement>("#settings");
  const cog = $("#cog");
  const open = () => {
    if (!dialog.open) dialog.showModal();
    tracerFail();
    if (!asking) return;
    placeConfirm();
    $("#confirm-run").focus();
  };
  cog.addEventListener("click", open);
  $("#notice-open").addEventListener("click", open);
  $("#notice-close").addEventListener("click", () => showNotice(false));
  $("#settings-close").addEventListener("click", () => dialog.close());
  // the dialog has no padding, so a click on the dialog itself is a click on the backdrop
  dialog.addEventListener("click", (e) => {
    const r = dialog.getBoundingClientRect();
    if (e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dialog.close();
  });
  dialog.addEventListener("close", () => {
    if (asking) placeConfirm();
    else if (badFields().length) showChoice();
    tracerFail();
    cog.focus();
  });
}

function setupConfirm() {
  $("#confirm-run").addEventListener("click", () => answer(true));
  $("#confirm-cancel").addEventListener("click", () => answer(false));
  addEventListener("keydown", (e) => {
    if (!asking) return;
    if (e.key === "Escape") {
      e.preventDefault(); // the settings stay open
      answer(false);
    }
    // Enter on a focused button clicks it already
    else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) answer(true);
  });
}

// Fills el with texts that wrap only between them, not inside.
function setParts(el: HTMLElement, texts: string[]) {
  el.replaceChildren(...texts.filter(Boolean).map((t) => {
    const span = document.createElement("span");
    span.textContent = t;
    return span;
  }));
}

// the only round that fires, or "" for the best of all
const roundName = () => state.rounds?.rounds[state.round]?.name ?? "";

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
  if (wanted && !q.shooter) wanted = null;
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

// The key of the results of a choice in the store: all that changes a result.
function runKey(c: Choice) {
  return JSON.stringify([BUILD_ID, state.data.source, state.data.version, c.shooter, c.round, c.lines, c.opts, c.tracer]);
}

// The results of choice c that the store has. A forced round also takes the targets of the run of all rounds,
// whose results hold each round. rounds gives the shell of such a result; without it, the shell is null.
async function stored(c: Choice, rounds?: Shell[]) {
  const out = new Map<string, SimResult>();
  for (const [target, s] of await store.results(runKey(c))) out.set(target, JSON.parse(s));
  if (c.round < 0) return out;
  for (const [target, s] of await store.results(runKey({ ...c, round: -1 }))) {
    if (out.has(target)) continue;
    const all: SimResult = JSON.parse(s);
    const r = all.each?.[c.round];
    if (!r || all.each!.length !== (rounds?.length ?? all.each!.length)) continue;
    out.set(target, { shooter: all.shooter, target, shell: rounds?.[c.round] ?? null, views: r.views, score: r.score, ms: r.ms, shots: r.shots, extra: r.extra });
  }
  return out;
}

// The choice of a run in the store, or null when its key is of an older page with another shape.
function choiceOf(run: string): Choice | null {
  const k = JSON.parse(run);
  return Array.isArray(k) && k.length === 8 ? { shooter: k[3], round: k[4], lines: k[5], opts: k[6], tracer: k[7] } : null;
}

const onOff = (what: string) => (v: boolean | number) => `${what} ${v ? "on" : "off"}`;
const OPTION_TEXT: Record<keyof Options, (v: boolean | number) => string> = {
  range: (v) => `distance ${v} m`,
  followUps: onOff("follow-ups"),
  pairs: onOff("pairs"),
  returnFire: onOff("return fire check"),
  window: (v) => `follow-ups in ${v} s`,
  stock: (v) => `${v ? "stock" : "aced"} loader`,
  lastRound: (v) => (v ? "last round in the magazine" : "full magazine"),
  seatChange: (v) => `seat change ${(v as number) < 0 ? "as in the game" : `${v} s`}`,
  override: (v) => `commander ${v ? "fires" : "does not fire"}`,
  drives: (v) => `drive ${v ? "stops" : "does not stop"} the gun`,
  outside: (v) => `outside parts ${v ? "" : "do not "}count`,
};

// The settings of o that differ from those of from, in words.
const optionsText = (o: Options, from: Options) => (Object.keys(OPTION_TEXT) as (keyof Options)[])
  .filter((k) => o[k] !== from[k]).map((k) => OPTION_TEXT[k](o[k]));
const modelText = (o: Options) => optionsText(o, defaults!).join(", ") || "default model";

// What c changes in the last run, in words.
function changeText(c: Choice) {
  const from = wanted ?? (state as Choice);
  return [
    c.lines !== from.lines ? `${c.lines} lines a round` : "",
    c.tracer !== from.tracer ? TRACER_LABEL[c.tracer] : "",
    ...optionsText(c.opts, from.opts),
  ].filter(Boolean).join(", ");
}

function setupSaved() {
  const dialog = $<HTMLDialogElement>("#saved");
  const list = $("#saved-list");
  let runs: store.SavedRun[] = [];
  const ask = (on: boolean) => {
    $("#saved-ask").hidden = !on;
    $("#saved-clear").hidden = on || !runs.length;
  };
  const show = async () => {
    try {
      await store.prune(state.run);
      runs = await store.list();
    } catch (err) {
      runs = [];
      list.textContent = `Cannot read the saved results: ${message(err)}`;
      $("#saved-sum").textContent = "";
      return ask(false);
    }
    const bytes = runs.reduce((a, r) => a + r.bytes, 0);
    $("#saved-sum").textContent = runs.length ? `${runs.length} saved run${runs.length === 1 ? "" : "s"}, ${size(bytes)}` : "No saved results. The page saves the results of each run here.";
    list.innerHTML = runs.map((r, i) => savedRow(r, i)).join("");
    ask(false);
  };
  const change = async (work: Promise<void>) => {
    try {
      await work;
    } catch (err) {
      $("#saved-sum").textContent = `Cannot delete: ${message(err)}`;
      return;
    }
    await show();
    $("#saved-close").focus();
  };
  $("#saved-open").addEventListener("click", () => {
    dialog.showModal();
    void show();
  });
  $("#saved-close").addEventListener("click", () => dialog.close());
  $("#saved-clear").addEventListener("click", () => {
    $("#saved-question").textContent = `Delete all ${runs.length} saved runs?`;
    ask(true);
    $("#saved-no").focus();
  });
  $("#saved-no").addEventListener("click", () => {
    ask(false);
    $("#saved-clear").focus();
  });
  $("#saved-yes").addEventListener("click", () => change(store.clear()));
  list.addEventListener("click", (e) => {
    const button = (e.target as Element).closest<HTMLElement>("[data-do]");
    if (!button) return;
    const { run } = runs[Number(button.dataset.i)];
    if (button.dataset.do === "delete") return void change(store.remove(run));
    const c = choiceOf(run)!;
    dialog.close();
    void choose(c, `Open the saved results of ${name(c.shooter)}?`);
  });
}

const size = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} kB`);

function savedRow(r: store.SavedRun, i: number) {
  const c = choiceOf(r.run);
  const why = !shown ? "Open the game folder first" : !c || runKey(c) !== r.run ? "From another version of the page or the game" : "";
  const now = r.run === state.run;
  const round = !c || c.round < 0 ? "best of all rounds" : `only ${esc(r.names?.round || r.first?.shell?.name || `round ${c.round + 1}`)}`;
  return `<li><div><b>${c ? esc(r.names?.shooter ?? name(c.shooter)) : "Unknown run"}</b> <span>${round}</span></div>`
    + `<div class="saved-do">${now ? `<span class="muted">shown now</span>` : `<button class="open-btn" data-do="open" data-i="${i}"${why ? " disabled" : ""}>Open</button>`}`
    + `<button class="chip" data-do="delete" data-i="${i}">Delete</button></div>`
    + (c ? `<div class="saved-more">${c.lines} lines, ${esc(modelText(c.opts))}, traced with ${TRACER_LABEL[c.tracer]}</div>` : "")
    + `<div class="saved-more">${r.count} targets, ${size(r.bytes)}, ${new Date(r.last).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</div>`
    + (why ? `<div class="saved-more">${why}</div>` : "") + `</li>`;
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

// The shooter's rounds at the range: click one to fire only it, click it again for the best of all.
function roundsPanel() {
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
let roundsWidth = 0; // of the header at the last layout of the rounds

function highlightRound(index: number) {
  document.querySelectorAll<HTMLElement>("#rounds .round").forEach((el) => el.classList.toggle("hl", Number(el.dataset.index) === index));
}

let tipCard: HTMLElement | null = null; // the card whose tooltip shows

// Draws the tooltip of a card again when the card is that of changed, or when its target still has no result:
// each other target then changes its place in the queue.
function refreshTip(changed = "") {
  const id = tipCard?.dataset.id;
  if (!id || id !== changed && state.results.has(id)) return;
  showTooltip(tipCard!, $("#tooltip").classList.contains("pinned"));
}

// In a narrow window the box stands under the trees, so it covers no card and keeps the last details.
const docked = matchMedia("(max-width: 1000px)");

function hideTip() {
  if (docked.matches) return highlightRound(-1);
  clearTip();
}

function clearTip() {
  tipCard = null;
  $("#tooltip").replaceChildren();
  $("#tooltip").hidden = true;
  highlightRound(-1);
}

function progress() {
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
  const stopped = state.stopped || (!pool.length && done < total ? tracerError && "the ray tracer does not start" || "all compute workers failed. Change the number of workers to start new ones." : "");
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

const duration = (s: number) => (s < 55 ? `${Math.max(5, Math.ceil(s / 5) * 5)} s` : `${Math.round(s / 60)} min`);

function paint(id: string) {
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

function shellType(t: string) {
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

// The card score of each of the three gains.
function cardGains(views: View[]) {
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

const pct = (s: number) => `${Math.round(s * 100)}%`;
const secs = (s: number) => `${s.toFixed(1)} s`;

const FORMULA = "Score = kills + 0.4 × pens that do not kill. Front counts 50%, side 30%, rear 20%.";
let details = localStorage.getItem("shotdb.details") === "1"; // the hover box shows all values

function setDetails(on: boolean) {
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
function roundTooltip(el: HTMLElement, s: Shell) {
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

function showTooltip(el: HTMLElement, pinned = false) {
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

function syncUrl() {
  const p = new URLSearchParams(location.search);
  p.delete("shooter"); // from older links: the page does not pick a shooter by itself
  p.delete("mode");
  !state.nations || state.nations.size === trees.length ? p.delete("nations") : p.set("nations", [...state.nations].join(","));
  state.view === "vertical" ? p.delete("view") : p.set("view", state.view);
  state.view === "nation" ? p.set("nation", state.nation) : p.delete("nation");
  history.replaceState(null, "", `?${p}`);
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

// The setups come last, after all variables of the page have their values.
startManager();
setupWorkers();
setupTrees();
setupLines();
setupTracer();
setupModel();
setupCards();
setupView();
setupPicker();
setupConfirm();
setupSettings();
setupSaved();
setupOpen();
