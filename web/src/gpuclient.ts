// The compute worker's side of the WebGPU worker (gpu.ts). It gives compute.wasm the same calls as gl.ts.
import type { FromGpu, ToGpu } from "./types";

type Bytes = Uint8Array<ArrayBuffer>;

export class GpuClient {
  losses = 0; // calls that failed because the device was lost
  private seq = 0;
  private readonly calls = new Map<number, { resolve: (out?: ArrayBuffer) => void; reject: (err: Error) => void }>();

  private constructor(private readonly port: MessagePort) {
    port.onmessage = ({ data }: MessageEvent<FromGpu>) => {
      const call = this.calls.get(data.id)!;
      this.calls.delete(data.id);
      if (data.lost) this.losses++;
      if (data.error !== undefined) call.reject(new Error(data.error));
      else call.resolve(data.out);
    };
  }

  static async open(port: MessagePort): Promise<GpuClient> {
    const c = new GpuClient(port);
    await c.call((id) => ({ op: "open", id }), []);
    return c;
  }

  private call(m: (id: number) => ToGpu, transfer: Transferable[]): Promise<ArrayBuffer | undefined> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.calls.set(id, { resolve, reject });
      this.port.postMessage(m(id), transfer);
    });
  }

  scene(nodes: Bytes, tris: Bytes, parts: Bytes) {
    const scene = ++this.seq;
    this.port.postMessage({ op: "scene", scene, nodes, tris, parts } satisfies ToGpu, [nodes.buffer, tris.buffer, parts.buffer]);
    return {
      trace: async (groups: Bytes, rays: Bytes, count: number) =>
        new Uint8Array((await this.call((id) => ({ op: "trace", id, scene, groups, rays, count }), [groups.buffer, rays.buffer]))!),
      free: () => this.port.postMessage({ op: "free", scene } satisfies ToGpu),
    };
  }
}
