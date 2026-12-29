// The settings, and the question before a change stops a queue.
import { showNotice } from "./folder";
import { stored } from "./saved";
import { name, state, TRACER_LABEL } from "./state";
import { details, FORMULA, setDetails } from "./tooltips";
import { $, message, save } from "./util";
import { pool, restartTracer, tell, tracerFail } from "./workers";
import type { Choice, Limits, Options, Tracer } from "./types";

const MODEL_KEY = "shotdb.model"; // the model settings that differ from the defaults
export function savedModel(): Partial<Options> {
  try {
    return JSON.parse(localStorage.getItem(MODEL_KEY) ?? "{}");
  } catch {
    return {};
  }
}

// The manager gives the counts in its first message, "samples". A change starts the queue of the shooter again.
export function setupLines() {
  const select = $<HTMLSelectElement>("#lines");
  select.addEventListener("change", () => {
    ask();
  });
}

// A change starts the queue of the shooter again with new compute workers.
export function setupTracer() {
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

export function webgpuNote() {
  $("#webgpu-note").hidden = tracer() !== "webgpu" || !!state.tracerError; // the error tells the same
}

// Asks for the queue of the settings as they are now.
function ask(slot = "#confirm-slot") {
  if (!badFields().length) return void choose(edited(), "", slot);
  // the question would be about the settings before
  if (asking) hideQuestion();
}

const UNITS: Record<keyof Limits, string> = { range: "m", window: "s", seatChange: "s" };

// The number boxes with a value out of the limits. Each shows its limits.
function badFields() {
  if (!state.limits) return [];
  return (Object.keys(UNITS) as (keyof Limits)[]).filter((k) => {
    const el = field(k) as HTMLInputElement;
    const [min, max] = state.limits![k];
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
export function setupModel() {
  $("#model").addEventListener("change", () => {
    modelState(model());
    ask("#model-slot");
  });
  $("#model").addEventListener("input", badFields);
  $("#model-reset").addEventListener("click", () => {
    if (!state.defaults) return;
    fillModel(state.defaults);
    ask("#model-slot");
  });
}

const modelFields = () => document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("#model [data-opt]");
const field = (k: keyof Options) => $<HTMLInputElement | HTMLSelectElement>(`#model [data-opt="${k}"]`);
// the model of the shown queue, or before the first queue the kept one
export const shownModel = (): Options => state.opts ?? { ...state.defaults!, ...savedModel() };
// Puts Shots, the ray tracer and the model of c, or of the shown queue, in the settings.
export function showChoice(c: Pick<Choice, "lines" | "tracer" | "opts"> = { ...state, opts: shownModel() }) {
  if (c.lines) $<HTMLSelectElement>("#lines").value = String(c.lines);
  $<HTMLSelectElement>("#tracer").value = c.tracer;
  webgpuNote();
  fillModel(c.opts);
}

// The model in the settings, in the key order of the defaults. A number out of its limits does not count.
export function model(): Options {
  const o: Record<string, boolean | number> = { ...(state.defaults ?? shownModel()) };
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

export function fillModel(o: Options) {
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

export function setupCards() {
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

export function legend(o: Options) {
  $("#legend-follow").hidden = !o.followUps;
  $("#legend-pairs").hidden = !o.pairs;
  $(".legend-gain").hidden = !o.followUps && !o.pairs;
}

// Only the settings that differ from the defaults are kept, so that a new default reaches them.
export function run(c: Choice) {
  choices++;
  state.wanted = c;
  if (c.lines) save("shotdb.lines", String(c.lines));
  const changed = Object.entries(c.opts).filter(([k, v]) => !state.defaults || state.defaults[k as keyof Options] !== v);
  save(MODEL_KEY, JSON.stringify(Object.fromEntries(changed)));
  tell({ op: "run", shooter: c.shooter, round: c.round, lines: c.lines, options: JSON.stringify(c.opts) });
  save("shotdb.tracer", c.tracer);
  if (c.tracer === state.tracer) return;
  // This comes after "run", so that the new workers get no target of the old queue.
  state.tracer = c.tracer;
  if (state.managerDown) return; // the next open starts the workers
  restartTracer();
}

// The shooter and the round of the open question, or of the last run, with the settings as they are now.
// The queue of the last run can still be on its way from the manager.
export function edited(): Choice {
  const { shooter, round } = asking?.c ?? state.wanted ?? state;
  return { shooter, round, lines: lines(), opts: model(), tracer: tracer() };
}
export const lines = () => Number($<HTMLSelectElement>("#lines").value) || state.lines;
export const tracer = () => $<HTMLSelectElement>("#tracer").value as Tracer;

// The choice in the confirm bar. In the open settings the bar stands in slot, and the focus goes back to back.
export let asking: { c: Choice; slot: string; back: HTMLElement | null } | null = null;
let choices = 0; // a choice that still reads the store ends when a newer one comes

// Runs choice c. When the queue still has work and the store does not have all results of c, the confirm bar
// asks first. The settings show the choice that Run starts: a new question replaces the old one, and its choice
// holds the changes of the old one. Cancel puts the settings back to the shown queue.
export async function choose(c: Choice, question = "", slot = "#confirm-slot") {
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const busy = () => state.shooter !== "" && state.progress.done < state.progress.total && !state.stopped && pool.length > 0;
  if (!busy()) return run(c);
  const n = ++choices;
  // the settings went back to those of the queue that runs
  if (!question && JSON.stringify(c) === JSON.stringify(state.wanted)) return hideQuestion();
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
  const from = state.wanted ?? state;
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

export function answer(yes: boolean) {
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

export function setupSettings() {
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

export function setupConfirm() {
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
// "" while the manager has not sent the defaults
export const modelText = (o: Options) => state.defaults ? optionsText(o, state.defaults).join(", ") || "default model" : "";

// What c changes in the last run, in words.
function changeText(c: Choice) {
  const from = state.wanted ?? (state as Choice);
  return [
    c.lines !== from.lines ? `${c.lines} lines a round` : "",
    c.tracer !== from.tracer ? TRACER_LABEL[c.tracer] : "",
    ...optionsText(c.opts, from.opts),
  ].filter(Boolean).join(", ");
}
