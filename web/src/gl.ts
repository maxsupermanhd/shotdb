// Traces the leaf rays of the shots with WebGL2, for browsers with no WebGPU that works. It gives
// compute.wasm the same calls and the same bytes as gpu.ts. See rays.glsl for the shader.
import code from "./rays.glsl";

const WIDTH = 2048; // texels, as in rays.glsl
const TEXEL = 16; // bytes
const NAMES = ["nodes", "tris", "parts", "groups", "rays"];
const FAILED = 0xffffffff;

const vertex = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`;

export class Gl {
  private idle: Scene[] = []; // scenes of finished targets, for their textures
  private pixels = new Uint32Array(0);

  private constructor(
    readonly gl: WebGL2RenderingContext,
    readonly count: WebGLUniformLocation,
  ) {}

  static open(): Gl {
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2", { powerPreference: "high-performance", antialias: false, depth: false });
    if (!gl) throw new Error("this browser has no WebGL2 in workers");
    const program = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, code]] as const;
    const logs = shaders.map(([type, source]) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      gl.attachShader(program, s);
      return s;
    });
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(`the shader does not link: ${logs.map((s) => gl.getShaderInfoLog(s)).join("")} ${gl.getProgramInfoLog(program)}`);
    gl.useProgram(program);
    NAMES.forEach((name, i) => gl.uniform1i(gl.getUniformLocation(program, name), i));
    return new Gl(gl, gl.getUniformLocation(program, "count")!);
  }

  scene(nodes: Uint8Array, tris: Uint8Array, parts: Uint8Array): Scene {
    const s = this.idle.pop() ?? new Scene(this);
    [nodes, tris, parts].forEach((data, i) => s.upload(i, data));
    return s;
  }

  // The array for the pixels of one trace, valid until the next call.
  room(size: number): Uint32Array {
    if (this.pixels.length < size) this.pixels = new Uint32Array(Math.ceil(size * 1.25));
    return this.pixels.subarray(0, size);
  }

  free(s: Scene) {
    this.idle.push(s);
  }
}

class Scene {
  private textures: { texture: WebGLTexture; rows: number }[] = []; // in the order of NAMES, then the two outputs
  private frame: WebGLFramebuffer;
  private read: WebGLBuffer;

  constructor(private parent: Gl) {
    this.frame = parent.gl.createFramebuffer();
    this.read = parent.gl.createBuffer();
  }

  // Binds texture i with room for rows, and tells whether it is new.
  private room(i: number, rows: number): boolean {
    const { gl } = this.parent;
    gl.activeTexture(gl.TEXTURE0 + i);
    const old = this.textures[i];
    if (old && old.rows >= rows) {
      gl.bindTexture(gl.TEXTURE_2D, old.texture);
      return false;
    }
    if (old) gl.deleteTexture(old.texture);
    const max: number = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (rows > max) throw new Error(`${rows} rows do not fit in a texture of ${max}`);
    const texture = gl.createTexture();
    const size = Math.min(max, Math.ceil(rows * 1.5));
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, WIDTH, size);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.textures[i] = { texture, rows: size };
    return true;
  }

  upload(i: number, data: Uint8Array) {
    const { gl } = this.parent;
    const texels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
    const count = data.length / TEXEL;
    const full = Math.floor(count / WIDTH);
    this.room(i, Math.ceil(count / WIDTH));
    if (full > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, WIDTH, full, gl.RGBA_INTEGER, gl.UNSIGNED_INT, texels);
    if (count % WIDTH) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, full, count % WIDTH, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, texels, full * WIDTH * 4);
  }

  // Gives the same bytes as Scene.trace of gpu.ts.
  async trace(groups: Uint8Array, rays: Uint8Array, count: number): Promise<Uint8Array> {
    const { gl, count: location } = this.parent;
    this.upload(3, groups);
    this.upload(4, rays);
    const rows = Math.ceil(count / WIDTH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    for (let k = 0; k < 2; k++) {
      if (this.room(5 + k, rows)) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, this.textures[5 + k].texture, 0);
    }
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    // the scenes share the context, so each trace binds its own textures
    for (let i = 0; i < NAMES.length; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i].texture);
    }
    gl.uniform1ui(location, count);
    gl.viewport(0, 0, WIDTH, rows);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const size = rows * WIDTH * TEXEL;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.read);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 2 * size, gl.STREAM_READ);
    for (let k = 0; k < 2; k++) {
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + k);
      gl.readPixels(0, 0, WIDTH, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, k * size);
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    while (sync && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) await tick();
    gl.deleteSync(sync);
    const pixels = this.parent.room((2 * size) / 4);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.read);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const error = gl.getError();
    if (error || gl.isContextLost()) throw new Error(`WebGL error ${error}`);
    return pack(pixels, count);
  }

  free() {
    this.parent.free(this);
  }
}

// The head (rays, capacity, used), the results and the hits, from the pixels of the two outputs.
function pack(pixels: Uint32Array, count: number): Uint8Array {
  const second = pixels.length / 2;
  let used = 0;
  for (let i = 0; i < count; i++) if (pixels[i * 4] !== FAILED) used += pixels[i * 4];
  const out = new Uint32Array(4 + 2 * (count + used));
  out.set([count, used, used]);
  const hits = 4 + 2 * count;
  let next = 0;
  for (let i = 0; i < count; i++) {
    const a = i * 4, b = second + a;
    const n = pixels[a];
    out[4 + 2 * i] = next;
    out[5 + 2 * i] = n;
    if (n === FAILED) continue;
    for (let k = 0; k < n; k++) {
      out[hits + 2 * next] = (pixels[a + 1 + (k >> 1)] >>> (16 * (k & 1))) & 0xffff;
      out[hits + 2 * next + 1] = k === 0 ? pixels[a + 3] : pixels[b + k - 1];
      next++;
    }
  }
  return new Uint8Array(out.buffer);
}

// Lets the other events of the worker run. setTimeout waits 4 ms or more when it repeats, and a message does not.
const channel = new MessageChannel();
const waiting: (() => void)[] = [];
channel.port1.onmessage = () => waiting.shift()?.();

function tick(): Promise<void> {
  return new Promise((r) => {
    waiting.push(r);
    channel.port2.postMessage(0);
  });
}
