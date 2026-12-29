// The WebGPU worker: it owns the only device and traces the leaf rays for all compute workers,
// which call it through gpuclient.ts. See sim/batch.go for the arrays and rays.wgsl for the shader.
//
// Each device and each upload takes part of the memory that the CPU can write directly. It is only
// 256 MB on many cards, and Firefox stops long before it is full. So one device serves all workers,
// the uploads go in small pieces with a limit on what is in flight, and the buffers are used again.
/// <reference path="./webgpu.d.ts" />
import code from "./rays.wgsl";
import type { FromGpu, ToGpu } from "./types";

declare const self: DedicatedWorkerGlobalScope;

const RESULT = 8; // bytes of a RayResult and of a RayHit
const HEAD = 16;
const PIECE = 128 << 10; // bytes of one upload
const IN_FLIGHT = 768 << 10; // the staging pool of wgpu starts with 1 MB and grows when that is full
const SLOTS = 4; // traces at once
const MIN_RAYS = 4096; // a smaller batch counts as this many for the room of its hits: its hits a ray say little about the next batches

type Bytes = Uint8Array<ArrayBuffer>;
type Buffers = (GPUBuffer | undefined)[];

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

class Gpu {
  lost = "";
  private staged = 0; // bytes of the uploads that the card has not finished
  private unsent = 0; // of those, the bytes since the last submit
  private uploads: Promise<unknown> = Promise.resolve();
  private readonly slots: Buffers[] = Array.from({ length: SLOTS }, () => []); // free ones: groups, rays, head, results, hits, read
  private readonly queued: ((slot: Buffers) => void)[] = [];
  private turn: Promise<void> | undefined; // the next look for finished work, for all that wait
  private hitsPerRay = 1;
  readonly scenes: Buffers[] = []; // free ones: nodes, tris, parts

  private constructor(
    private readonly device: GPUDevice,
    private readonly pipeline: GPUComputePipeline,
  ) {
    void device.lost.then((info) => (this.lost ||= info.message || "the device is lost"));
    // A refused call gives wrong results and no exception.
    device.onuncapturederror = ({ error }) => {
      this.lost ||= error.message;
      device.destroy();
    };
  }

  static async open(): Promise<Gpu> {
    if (!navigator.gpu) throw new Error("this browser has no WebGPU in workers");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("WebGPU gives no adapter");
    const device = await adapter.requestDevice();
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    return new Gpu(device, pipeline);
  }

  // A call can fail before the browser tells that the device is lost, so this waits for a short time.
  async isLost(): Promise<boolean> {
    if (!this.lost) await Promise.race([this.device.lost, new Promise((r) => setTimeout(r, 100))]);
    return this.lost !== "";
  }

  private room(set: Buffers, i: number, size: number, usage: number): GPUBuffer {
    const old = set[i];
    if (old && old.size >= size) return old;
    old?.destroy();
    return (set[i] = this.device.createBuffer({ size: Math.ceil((size * 1.25) / 16) * 16, usage }));
  }

  private submit(commands: GPUCommandBuffer[]) {
    this.device.queue.submit(commands);
    const bytes = this.unsent;
    if (!bytes) return;
    this.unsent = 0;
    void this.device.queue.onSubmittedWorkDone().then(() => (this.staged -= bytes));
  }

  // Firefox looks for finished work only every 100 ms, or on a submit. The error scope gives an
  // answer when Firefox did the submit: without it, a busy PC gets submits faster than it does them.
  private async look() {
    this.device.pushErrorScope("validation");
    this.submit([]);
    const error = await this.device.popErrorScope();
    if (error) throw new Error(error.message);
  }

  private async poll(done: () => boolean) {
    while (!done()) {
      if (this.lost) throw new Error(this.lost);
      this.turn ??= this.look().finally(() => (this.turn = undefined));
      await this.turn;
    }
  }

  // Writes data to the buffers of a set, from index first.
  private upload(set: Buffers, first: number, data: Bytes[]): Promise<void> {
    const { STORAGE, COPY_SRC, COPY_DST } = GPUBufferUsage;
    const work = this.uploads.then(async () => {
      for (const [i, d] of data.entries()) {
        const buffer = this.room(set, first + i, d.length, STORAGE | COPY_SRC | COPY_DST);
        for (let at = 0; at < d.length; at += PIECE) {
          const n = Math.min(PIECE, d.length - at);
          await this.poll(() => this.staged + n <= IN_FLIGHT);
          this.device.queue.writeBuffer(buffer, at, d, at, n);
          this.staged += n;
          this.unsent += n;
        }
      }
    });
    this.uploads = work.catch(() => {}); // the caller gets the error
    return work;
  }

  async load(data: Bytes[]): Promise<Buffers> {
    const scene = this.scenes.pop() ?? [];
    try {
      await this.upload(scene, 0, data);
    } catch (err) {
      this.scenes.push(scene);
      throw err;
    }
    return scene;
  }

  // Gives the head (rays, capacity, used), the results and the hits in one array.
  async trace(scene: Buffers, groups: Bytes, rays: Bytes, count: number): Promise<ArrayBuffer> {
    const slot = this.slots.pop() ?? (await new Promise<Buffers>((r) => this.queued.push(r)));
    try {
      const { device, pipeline } = this;
      const { STORAGE, COPY_SRC, COPY_DST, MAP_READ } = GPUBufferUsage;
      const capacity = Math.ceil(Math.max(count, MIN_RAYS) * this.hitsPerRay);
      const total = HEAD + (count + capacity) * RESULT;
      await this.upload(slot, 0, [groups, rays, new Uint8Array(new Uint32Array([count, capacity, 0, 0]).buffer)]);
      const results = this.room(slot, 3, count * RESULT, STORAGE | COPY_SRC);
      const hits = this.room(slot, 4, capacity * RESULT, STORAGE | COPY_SRC);
      const read = this.room(slot, 5, total, MAP_READ | COPY_DST);

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      const entries = [...scene, ...slot.slice(0, 5)].map((buffer, binding) => ({ binding, resource: { buffer: buffer! } }));
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
      const groupsOf64 = Math.ceil(count / 64);
      const width = Math.min(groupsOf64, 65535);
      pass.dispatchWorkgroups(width, Math.ceil(groupsOf64 / width));
      pass.end();
      encoder.copyBufferToBuffer(slot[2]!, 0, read, 0, HEAD);
      encoder.copyBufferToBuffer(results, 0, read, HEAD, count * RESULT);
      encoder.copyBufferToBuffer(hits, 0, read, HEAD + count * RESULT, capacity * RESULT);
      this.submit([encoder.finish()]);

      let done = false;
      const mapped = read.mapAsync(GPUMapMode.READ, 0, total).finally(() => (done = true));
      mapped.catch(() => {}); // the await below gives the error
      await this.poll(() => done);
      await mapped;
      const range = read.getMappedRange(0, total);
      const used = new Uint32Array(range, 0, 3)[2];
      const out = range.slice(0, HEAD + (count + Math.min(used, capacity)) * RESULT);
      read.unmap();
      this.hitsPerRay = Math.max(this.hitsPerRay, (1.25 * used) / Math.max(count, MIN_RAYS));
      return out;
    } finally {
      const next = this.queued.shift();
      if (next) next(slot);
      else this.slots.push(slot);
    }
  }
}

let gpu: Promise<Gpu> | undefined;

// The device, or a new one when the last one failed.
async function device(): Promise<Gpu> {
  const last = gpu;
  const g = await last?.catch(() => undefined);
  // another caller can have opened a new one in the meantime
  if (gpu === last && (!g || g.lost)) gpu = Gpu.open();
  return gpu!;
}

const drops = new Map<number, () => void>(); // compute worker id -> frees its scenes

self.onmessage = ({ data }: MessageEvent<{ id: number; port?: MessagePort }>) => {
  const { id, port } = data;
  if (!port) {
    drops.get(id)?.();
    drops.delete(id);
    return;
  }
  const scenes = new Map<number, { gpu: Promise<Gpu>; buffers: Promise<Buffers> }>();
  const free = (key: number) => {
    const s = scenes.get(key);
    if (s) Promise.all([s.gpu, s.buffers]).then(([gpu, buffers]) => gpu.scenes.push(buffers), () => {}); // trace gives the error of a load
    scenes.delete(key);
  };
  drops.set(id, () => {
    port.close();
    [...scenes.keys()].forEach(free);
  });
  port.onmessage = async ({ data: m }: MessageEvent<ToGpu>) => {
    if (m.op === "free") return free(m.scene);
    if (m.op === "scene") {
      const gpu = device();
      const buffers = gpu.then((g) => g.load([m.nodes, m.tris, m.parts]));
      buffers.catch(() => {});
      scenes.set(m.scene, { gpu, buffers });
      return;
    }
    const scene = m.op === "trace" ? scenes.get(m.scene) : undefined;
    try {
      if (m.op === "open") {
        await device();
        port.postMessage({ id: m.id } satisfies FromGpu);
        return;
      }
      const out = await (await scene!.gpu).trace(await scene!.buffers, m.groups, m.rays, m.count);
      port.postMessage({ id: m.id, out } satisfies FromGpu, [out]);
    } catch (err) {
      const gpu = await scene?.gpu.catch(() => undefined);
      port.postMessage({ id: m.id, error: message(err), lost: await gpu?.isLost() } satisfies FromGpu);
    }
  };
};
