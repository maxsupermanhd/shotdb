// Traces the leaf rays of a target: fragments (sim.shot.fly) and splash rays
// (sim.shot.clear). The layouts match sim/batch.go and geom.Mesh.Flat.

struct Node { lo: vec3f, first: u32, hi: vec3f, count: u32, right: u32 }
struct Tri { a: vec3f, part: u32, e1: vec3f, invArea: f32, e2: vec3f }
struct Part { center: vec3f, flags: u32, thickness: f32, through: f32, restrain: f32, q: vec4f, cap: vec4f }
struct Group { o: vec3f, range: f32, pen0: f32, pen1: f32, dmg0: f32, dmg1: f32, src: i32, mech: u32 }
struct Ray { d: vec3f, group: u32 }
struct Head { rays: u32, capacity: u32, used: atomic<u32> }

@group(0) @binding(0) var<storage, read> nodes: array<Node>;
@group(0) @binding(1) var<storage, read> tris: array<Tri>;
@group(0) @binding(2) var<storage, read> parts: array<Part>;
@group(0) @binding(3) var<storage, read> groups: array<Group>;
@group(0) @binding(4) var<storage, read> rays: array<Ray>;
@group(0) @binding(5) var<storage, read_write> head: Head;
@group(0) @binding(6) var<storage, read_write> results: array<vec2u>;
@group(0) @binding(7) var<storage, read_write> hits: array<vec2u>;

const MODULE = 1u;
const SOLID = 2u;
const SPLASH = 2u; // the mech of splash rays
const FAILED = 0xffffffffu;
const NONE = 0xffffffffu;
const MAX_HITS = 64u;
const MAX_STACK = 48u;
const MAX_MODULES = 16u;
const MIN_COS = 0.05;
// Hits of one part this close are one hit on a shared edge. The CPU path uses
// 1e-6 m, which is less than the rounding here.
const SAME = 1e-5;

var<private> hitT: array<f32, MAX_HITS>;
var<private> hitCos: array<f32, MAX_HITS>;
var<private> hitPart: array<u32, MAX_HITS>;
var<private> hitCount: u32;

// trace fills the hit arrays, sorted by distance. It gives false when they are too small.
fn trace(o: vec3f, d: vec3f, maxT: f32) -> bool {
  hitCount = 0u;
  let inv = 1.0 / select(d, vec3f(1e-20), abs(d) < vec3f(1e-20));
  var stack: array<u32, MAX_STACK>;
  var top = 1u;
  stack[0] = 0u;
  while (top > 0u) {
    top--;
    let i = stack[top];
    let a = (nodes[i].lo - o) * inv;
    let b = (nodes[i].hi - o) * inv;
    let lo = min(a, b);
    let hi = max(a, b);
    if (max(max(lo.x, lo.y), max(lo.z, 0.0)) > min(min(hi.x, hi.y), min(hi.z, maxT))) { continue; }
    let first = nodes[i].first;
    let count = nodes[i].count;
    if (count == 0u) {
      if (top + 2u > MAX_STACK) { return false; }
      stack[top] = first;
      stack[top + 1u] = nodes[i].right;
      top += 2u;
      continue;
    }
    for (var k = first; k < first + count; k++) {
      let e1 = tris[k].e1;
      let e2 = tris[k].e2;
      let p = cross(d, e2);
      let det = dot(e1, p);
      if (abs(det) < 1e-14) { continue; }
      let f = 1.0 / det;
      let s = o - tris[k].a;
      let u = dot(s, p) * f;
      if (u < 0.0 || u > 1.0) { continue; }
      let q = cross(s, e1);
      let v = dot(d, q) * f;
      if (v < 0.0 || u + v > 1.0) { continue; }
      let t = dot(e2, q) * f;
      if (t <= 1e-9 || t >= maxT) { continue; }
      if (hitCount == MAX_HITS) { return false; }
      var j = hitCount;
      while (j > 0u && hitT[j - 1u] > t) {
        hitT[j] = hitT[j - 1u];
        hitCos[j] = hitCos[j - 1u];
        hitPart[j] = hitPart[j - 1u];
        j--;
      }
      hitT[j] = t;
      hitCos[j] = min(abs(det) * tris[k].invArea, 1.0);
      hitPart[j] = tris[k].part;
      hitCount++;
    }
  }
  return true;
}

// leave takes the exit of the crossing that starts at hit i off the list and gives its distance.
fn leave(i: u32) -> f32 {
  for (var j = i + 1u; j < hitCount; j++) {
    if (hitPart[j] != hitPart[i]) { continue; }
    hitPart[j] = NONE;
    if (hitT[j] - hitT[i] >= SAME) { return hitT[j]; }
  }
  return hitT[i];
}

fn splash(g: Group, to: u32) -> u32 {
  let way = parts[to].center - g.o;
  let dist = length(way);
  if (dist <= 1e-6) { return 1u; }
  if (!trace(g.o, way / dist, dist)) { return FAILED; }
  var armour = 0.0;
  for (var i = 0u; i < hitCount; i++) {
    let k = hitPart[i];
    if (k == NONE) { continue; }
    let chord = leave(i) - hitT[i];
    if (k == to || (parts[k].flags & MODULE) != 0u) { continue; }
    var thick = parts[k].thickness / max(hitCos[i], MIN_COS);
    if ((parts[k].flags & SOLID) != 0u && chord * 1000.0 > 0.05) { thick = chord * 1000.0; }
    armour += min(parts[k].q[SPLASH] * thick, parts[k].cap[SPLASH]);
    if (armour >= g.pen0) { return 0u; }
  }
  return 1u;
}

fn fragment(g: Group, d: vec3f) -> vec2u {
  if (!trace(g.o, d, g.range)) { return vec2u(0u, FAILED); }
  var found: array<vec2u, MAX_MODULES>;
  var n = 0u;
  var used = 0.0;
  for (var i = 0u; i < hitCount; i++) {
    let k = hitPart[i];
    if (k == NONE) { continue; }
    let chord = leave(i) - hitT[i];
    if (i32(k) == g.src) { continue; }
    let part = parts[k];
    let isModule = (part.flags & MODULE) != 0u;
    var charge = part.q[g.mech];
    if ((part.flags & SOLID) != 0u && chord * 1000.0 > 0.05) {
      charge *= chord * 1000.0;
    } else if (isModule) {
      charge *= part.thickness;
    } else {
      charge *= part.thickness / max(hitCos[i], MIN_COS);
    }
    charge = min(charge, part.cap[g.mech]);
    let cost = max(charge, part.through);
    let rem = g.pen0 + (g.pen1 - g.pen0) * min(1.0, hitT[i] / g.range) - used;
    if (rem <= 0.0) { break; }
    if (isModule) {
      var dmg = g.dmg1;
      if (g.pen1 > g.pen0) {
        dmg = g.dmg0 + (g.dmg1 - g.dmg0) * clamp((rem - g.pen0) / (g.pen1 - g.pen0), 0.0, 1.0);
      }
      if (rem < charge) { dmg *= part.restrain; }
      if (n == MAX_MODULES) { return vec2u(0u, FAILED); }
      found[n] = vec2u(k, bitcast<u32>(dmg));
      n++;
    }
    used += cost;
    if (cost > rem) { break; }
  }
  if (n == 0u) { return vec2u(0u, 0u); }
  let first = atomicAdd(&head.used, n);
  if (first + n > head.capacity) { return vec2u(0u, FAILED); }
  for (var i = 0u; i < n; i++) { hits[first + i] = found[i]; }
  return vec2u(first, n);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) size: vec3u) {
  let i = id.x + id.y * size.x * 64u;
  if (i >= head.rays) { return; }
  let ray = rays[i];
  let g = groups[ray.group];
  if (g.mech == SPLASH) {
    results[i] = vec2u(0u, splash(g, u32(ray.d.x)));
  } else {
    results[i] = fragment(g, ray.d);
  }
}
