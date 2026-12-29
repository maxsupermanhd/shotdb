// What the page knows: the opened game data, the shown queue and its results.
import type { Choice, Limits, Options, Outcome, Progress, Rounds, Source, TargetResult, Tracer, Tree, Unit } from "./types";

export const RANKS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
export const OUTCOMES: Outcome[] = ["kill", "pen", "shatter", "ricochet", "nonpen"];
export const OUTCOME_LABEL: Record<Outcome, string> = { kill: "Kill", pen: "Pen, no kill", shatter: "Pen, core broke", ricochet: "Ricochet", nonpen: "No pen" };
export const VIEW_WEIGHT = [0.5, 0.3, 0.2]; // front, side, rear, as sim.Views
export const params = new URLSearchParams(location.search);
const nationsParam = params.get("nations");
export const TRACER_LABEL: Record<Tracer, string> = { "": "the CPU", webgl: "WebGL2", webgpu: "WebGPU" };
export const state = {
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
  trees: [] as Tree[], // of the opened game data
  defaults: null as Options | null, // the model of the manager, from "samples"
  limits: null as Limits | null, // from the first message of the manager
  shown: null as { src: Source; label: string } | null, // the source of the trees on the page
  wanted: null as Choice | null, // the last choice that ran
  restarts: 0, // the new starts of failed workers in a row, with no good result between
  managerDown: false, // the manager failed, and the next open starts a new one
  tracerError: "", // why the ray tracer of the newest workers did not start
  stopped: "", // why the queue stopped, when the manager failed
};

export type TreeView = "vertical" | "horizontal" | "compact" | "nation";
function firstView(): TreeView {
  const v = params.get("view") ?? localStorage.getItem("shotdb.view");
  if (v === "horizontal" || v === "compact" || v === "nation") return v;
  return !params.has("view") && localStorage.getItem("shotdb.compact") === "1" ? "compact" : "vertical";
}

function firstTracer(): Tracer {
  const t = localStorage.getItem("shotdb.tracer");
  return t === "webgl" || t === "webgpu" ? t : "";
}

export function name(id: string) {
  return state.game.get(id)?.name ?? id;
}

export function nation(country: string) {
  return state.trees.find((t) => t.country === country)?.name ?? country;
}

// RB battle rating; NaN when the unit is not in the game data
export function br(id: string) {
  return state.game.get(id)?.br ?? NaN;
}

export function shootable(id: string) {
  return state.game.has(id);
}

// the only round that fires, or "" for the best of all
export const roundName = () => state.rounds?.rounds[state.round]?.name ?? "";
