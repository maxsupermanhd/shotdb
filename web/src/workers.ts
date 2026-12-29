// The manager worker (manager.wasm) reads the game files and runs the queue. It hands the targets to a pool of compute
// workers (compute.wasm) over MessagePorts.
import { setStatus } from "./folder";
import { managerFailed, onManager, progress } from "./queue";
import { savedModel, webgpuNote } from "./settings";
import { params, state, TRACER_LABEL } from "./state";
import { $, message, save } from "./util";
import type { ComputeFatal, ToManager } from "./types";

export let manager: Worker;
export const tell = (msg: ToManager, transfer: Transferable[] = []) => manager.postMessage(msg, transfer);
// speed: targets that a compute worker holds at once, one runs and the others wait; the manager keeps 2 for a bad value.
// On the GPU path a worker runs 2 at once.
const hold = () => Number(params.get("speed") ?? (state.tracer ? 3 : 2));
// A new manager has no game data and no compute workers.
export function startManager() {
  state.managerDown = false;
  manager = new Worker(new URL("./manager.js", import.meta.url), { type: "module" });
  manager.onmessage = ({ data }: MessageEvent<string>) => onManager(JSON.parse(data));
  manager.onerror = (e) => managerFailed(e.message || "the manager did not load");
  tell({ op: "hold", n: hold() });
  // The choice before a failure goes to the new manager: it keeps it for the next open.
  // The manager keeps its default for a count that it does not have.
  const c = state.wanted ?? state;
  tell({ op: "run", shooter: c.shooter, round: c.round, lines: c.lines || Number(localStorage.getItem("shotdb.lines")), options: JSON.stringify(c.opts ?? savedModel()) });
}

// Each compute worker keeps the tables, the shooter and the target that it runs, and nothing more.
type Peer = { id: number; worker: Worker; wasm: Promise<WebAssembly.Module> };
export const pool: Peer[] = [];
let computeWasm: Promise<WebAssembly.Module> | undefined; // compiled once: each compile takes 12 MB
let peerId = 0;
// A failed worker gets a new one, but only RESTARTS times in a row with no good result between.
const RESTARTS = 3;
const cores = navigator.hardwareConcurrency || 2;

// Default: half of the cores, at most 8.
export function setupWorkers() {
  const select = $<HTMLSelectElement>("#workers");
  for (let n = 1; n <= cores; n++) select.add(new Option(String(n)));
  const stored = Number(localStorage.getItem("shotdb.workers"));
  select.value = String(stored >= 1 && stored <= cores ? stored : Math.min(8, Math.max(1, Math.floor(cores / 2))));
  select.addEventListener("change", () => {
    save("shotdb.workers", select.value);
    state.restarts = 0;
    setWorkers(Number(select.value));
  });
  setWorkers(Number(select.value));
}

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
export function tracerFail() {
  const box = $("#tracer-fail");
  if ($<HTMLDialogElement>("#settings").open) $("#tracer-slot").append(box);
  else $(".subbar").prepend(box);
  $("#tracer-fail-text").textContent = state.tracerError;
  box.hidden = !state.tracerError;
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
    state.tracerError = `${TRACER_LABEL[state.tracer]} does not start: ${error}.`
      + (state.tracer === "webgpu" ? " In Firefox, set dom.webgpu.enabled to true in about:config and reload the page, or use the CPU." : "");
    tracerFail();
  } else {
    const what = gone.length === 1 ? "A compute worker failed" : `${gone.length} compute workers failed`;
    if (state.restarts < RESTARTS) {
      state.restarts++;
      setWorkers(Number($<HTMLSelectElement>("#workers").value));
      setStatus(`${what}: ${error}. ${gone.length === 1 ? "A new one" : "New ones"} started.`, true);
    } else {
      setStatus(`${what}: ${error}. This was failure ${RESTARTS + 1} in a row, so no new one started. ${pool.length} left.`, true);
    }
  }
  progress();
}

// Starts all compute workers again for the ray tracer of state.
export function restartTracer() {
  setWorkers(0);
  gpuWorker?.terminate();
  gpuWorker = undefined;
  state.restarts = 0;
  tell({ op: "hold", n: hold() });
  setWorkers(Number($<HTMLSelectElement>("#workers").value));
}

// A dropped worker stops at once: the manager puts its targets back in the queue.
export function setWorkers(n: number) {
  while (pool.length > n) {
    const peer = pool.pop()!;
    tell({ op: "drop", id: peer.id });
    peer.worker.terminate();
    gpuWorker?.postMessage({ id: peer.id });
  }
  if (pool.length < n && state.tracerError) {
    state.tracerError = "";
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
