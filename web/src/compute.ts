// Runs the shot simulation (compute.wasm) on the packets that the manager sends over a
// MessagePort. It reads only the collision resource of each target, from the Blob that comes
// with the target. It posts a ComputeFatal to the page when it fails.
import { Gl } from "./gl";
import { GpuClient } from "./gpuclient";
import type { ComputeFatal, FromCompute, Shot, ToCompute, Tracer } from "./types";

declare const self: DedicatedWorkerGlobalScope;

const GPU_TARGETS = 2; // targets at once on the GPU path: one is on the CPU while the other waits for the GPU

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
let failed = false;
const shots = new Set<Shot>(); // the targets in compute.wasm
const fatal = (error: string, tracer = false) => {
  if (failed) return;
  failed = true;
  self.postMessage({ op: "fatal", error, tracer, shots: [...shots] } satisfies ComputeFatal);
};

let start: (wasm: WebAssembly.Module) => void;
const module = new Promise<WebAssembly.Module>((r) => (start = r));
const ready = import(new URL("wasm_exec.js", self.location.href).href).then(async () => {
  const go = new Go();
  const instance = await WebAssembly.instantiate(await module, go.importObject);
  void go.run(instance).then(() => fatal("the Go program stopped"));
});
ready.catch((err) => fatal(message(err)));

let port: MessagePort;
let gpu: Promise<Gl | GpuClient> | undefined; // set when the page asks for the GPU path
let gpuDone = () => {};
let gen = 0; // the newest queue that the manager told of
// raw: the bytes of a target's collision resource, or the error of the read. The read starts on arrival.
const inbox: { p: Exclude<ToCompute, { op: "gen" }>; raw?: Promise<Uint8Array | string> }[] = [];
let busy = false;

self.onmessage = ({ data }: MessageEvent<{ wasm: WebAssembly.Module; port: MessagePort; gpu?: Tracer; gpuPort?: MessagePort }>) => {
  start(data.wasm);
  port = data.port;
  if (data.gpu) {
    const kind = data.gpu;
    gpu = (async () => (kind === "webgl" ? Gl.open() : GpuClient.open(data.gpuPort!)))();
    gpu.catch((err) => fatal(message(err), true));
  }
  port.onmessage = ({ data: p }: MessageEvent<ToCompute>) => {
    // The queue number counts on arrival, so that the targets of an older queue that wait in the inbox are skipped.
    if (p.op === "gen" || p.op === "shooter") gen = Math.max(gen, p.gen);
    if (p.op === "target") inbox.push({ p, raw: p.blob.arrayBuffer().then((b) => new Uint8Array(b), message) });
    else if (p.op !== "gen") inbox.push({ p });
    void pump();
  };
};

// The browser can drop a WebGL context or a WebGPU device, for example when the driver resets. The target then runs one more
// time on a new one. The WebGPU worker opens the new device by itself.
async function onGpu(p: Extract<ToCompute, { op: "target" }>, collision: Uint8Array): Promise<string> {
  const used = gpu!;
  const device = await used;
  const losses = device instanceof Gl ? 0 : device.losses;
  const result = await compute.simulateGpu(p.buf.slice(), collision, device); // the call takes the packet
  if (device instanceof Gl ? !device.gl.isContextLost() : device.losses === losses) return result;
  if (device instanceof Gl && gpu === used) {
    gpu = (async () => Gl.open())();
    gpu.catch((err) => fatal(message(err), true));
  }
  return compute.simulateGpu(p.buf, new Uint8Array(await p.blob.arrayBuffer()), await gpu!);
}

const reply = (r: FromCompute) => port.postMessage(r);

async function pump() {
  if (busy) return;
  busy = true;
  try {
    await ready;
    while (inbox.length && !failed) {
      const { p, raw } = inbox.shift()!;
      if (p.op === "tables") {
        const err = compute.tables(p.buf);
        if (err) fatal(`tables: ${err}`);
      } else if (p.op === "shooter") {
        if (p.gen !== gen) continue;
        const err = compute.shooter(p.buf, p.round, p.sample, p.options);
        if (err) fatal(`shooter: ${err}`);
      } else if (p.gen !== gen) {
        reply({ gen: p.gen, target: p.target });
      } else {
        const collision = await raw!;
        // The target counts as running only when the device is there: a device that does not start does not fail the target.
        await gpu;
        while (gpu && shots.size >= GPU_TARGETS) await new Promise<void>((r) => (gpuDone = r));
        if (p.gen !== gen) {
          reply({ gen: p.gen, target: p.target });
          continue;
        }
        if (typeof collision === "string") {
          reply({ gen: p.gen, target: p.target, result: JSON.stringify({ target: p.target, error: `cannot read the collision model: ${collision}` }) });
          continue;
        }
        const shot = { gen: p.gen, target: p.target };
        if (gpu) {
          shots.add(shot);
          void onGpu(p, collision)
            .then((result) => reply({ gen: p.gen, target: p.target, result }), (err) => fatal(message(err)))
            .finally(() => {
              shots.delete(shot);
              gpuDone();
            });
          await new Promise((r) => setTimeout(r, 0));
          continue;
        }
        shots.add(shot);
        const result = compute.simulate(p.buf, collision);
        // undefined when the Go program exits in the call, for example out of memory or on a stack overflow
        if (typeof result !== "string") throw new Error(`the Go program stopped in the shot at ${p.target}`);
        shots.delete(shot);
        reply({ gen: p.gen, target: p.target, result });
        // lets the port deliver what waits, so that a new queue number arrives before the next target
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } catch (err) {
    fatal(message(err));
  } finally {
    busy = false;
  }
}
