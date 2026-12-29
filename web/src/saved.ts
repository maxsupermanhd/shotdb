// The kept results: their keys, their use in a new queue and their list.
import * as store from "./store";
import { choose, modelText } from "./settings";
import { name, state, TRACER_LABEL } from "./state";
import { $, esc, message } from "./util";
import type { Choice, Shell, SimResult } from "./types";

// A hash of all that changes a result, which cmd/build puts in the bundle.
declare const BUILD_ID: string;

// The key of the results of a choice in the store: all that changes a result.
export function runKey(c: Choice) {
  return JSON.stringify([BUILD_ID, state.data.source, state.data.version, c.shooter, c.round, c.lines, c.opts, c.tracer]);
}

// The results of choice c that the store has. A forced round also takes the targets of the run of all rounds,
// whose results hold each round. rounds gives the shell of such a result; without it, the shell is null.
export async function stored(c: Choice, rounds?: Shell[]) {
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

export function setupSaved() {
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
  const why = !state.shown ? "Open the game folder first" : !c || runKey(c) !== r.run ? "From another version of the page or the game" : "";
  const now = r.run === state.run;
  const round = !c || c.round < 0 ? "best of all rounds" : `only ${esc(r.names?.round || r.first?.shell?.name || `round ${c.round + 1}`)}`;
  return `<li><div><b>${c ? esc(r.names?.shooter ?? name(c.shooter)) : "Unknown run"}</b> <span>${round}</span></div>`
    + `<div class="saved-do">${now ? `<span class="muted">shown now</span>` : `<button class="open-btn" data-do="open" data-i="${i}"${why ? " disabled" : ""}>Open</button>`}`
    + `<button class="chip" data-do="delete" data-i="${i}">Delete</button></div>`
    + (c ? `<div class="saved-more">${[`${c.lines} lines`, esc(modelText(c.opts)), `traced with ${TRACER_LABEL[c.tracer]}`].filter(Boolean).join(", ")}</div>` : "")
    + `<div class="saved-more">${r.count} targets, ${size(r.bytes)}, ${new Date(r.last).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</div>`
    + (why ? `<div class="saved-more">${why}</div>` : "") + `</li>`;
}
