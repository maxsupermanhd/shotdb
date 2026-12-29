#version 300 es
// The same tracer as rays.wgsl, as a fragment shader: one pixel is one ray. Each
// texture holds an array of sim/batch.go or geom.Mesh.Flat, one texel for 16 bytes.
precision highp float;
precision highp int;
precision highp usampler2D;

uniform usampler2D nodes; // 3 texels each
uniform usampler2D tris; // 3
uniform usampler2D parts; // 4
uniform usampler2D groups; // 3
uniform usampler2D rays; // 1
uniform uint count;

// The count of modules or FAILED, the parts as 4 times 16 bits, then their damage.
layout(location = 0) out uvec4 out0;
layout(location = 1) out uvec4 out1;

const uint WIDTH = 2048u; // of every texture, as in gl.ts
const uint MODULE = 1u;
const uint SOLID = 2u;
const uint SPLASH = 2u; // the mech of splash rays
const uint FAILED = 0xffffffffu;
const uint NONE = 0xffffffffu;
const int MAX_HITS = 64;
const int MAX_STACK = 48;
const int MAX_MODULES = 4;
const float MIN_COS = 0.05;
const float SAME = 1e-5; // see rays.wgsl

float hitT[MAX_HITS];
float hitCos[MAX_HITS];
uint hitPart[MAX_HITS];
int hitCount;

uvec4 at(usampler2D s, uint i) {
  return texelFetch(s, ivec2(i % WIDTH, i / WIDTH), 0);
}

// trace fills the hit arrays, sorted by distance. It gives false when they are too small.
bool trace(vec3 o, vec3 d, float maxT) {
  hitCount = 0;
  vec3 inv = 1.0 / mix(d, vec3(1e-20), lessThan(abs(d), vec3(1e-20)));
  uint stack[MAX_STACK];
  int top = 1;
  stack[0] = 0u;
  while (top > 0) {
    top--;
    uint i = stack[top] * 3u;
    uvec4 n0 = at(nodes, i);
    uvec4 n1 = at(nodes, i + 1u);
    vec3 a = (uintBitsToFloat(n0.xyz) - o) * inv;
    vec3 b = (uintBitsToFloat(n1.xyz) - o) * inv;
    vec3 lo = min(a, b);
    vec3 hi = max(a, b);
    if (max(max(lo.x, lo.y), max(lo.z, 0.0)) > min(min(hi.x, hi.y), min(hi.z, maxT))) continue;
    if (n1.w == 0u) {
      if (top + 2 > MAX_STACK) return false;
      stack[top] = n0.w;
      stack[top + 1] = at(nodes, i + 2u).x;
      top += 2;
      continue;
    }
    for (uint k = n0.w; k < n0.w + n1.w; k++) {
      uvec4 t0 = at(tris, k * 3u);
      uvec4 t1 = at(tris, k * 3u + 1u);
      vec3 e1 = uintBitsToFloat(t1.xyz);
      vec3 e2 = uintBitsToFloat(at(tris, k * 3u + 2u).xyz);
      vec3 p = cross(d, e2);
      float det = dot(e1, p);
      if (abs(det) < 1e-14) continue;
      float f = 1.0 / det;
      vec3 s = o - uintBitsToFloat(t0.xyz);
      float u = dot(s, p) * f;
      if (u < 0.0 || u > 1.0) continue;
      vec3 q = cross(s, e1);
      float v = dot(d, q) * f;
      if (v < 0.0 || u + v > 1.0) continue;
      float t = dot(e2, q) * f;
      if (t <= 1e-9 || t >= maxT) continue;
      if (hitCount == MAX_HITS) return false;
      int j = hitCount;
      while (j > 0 && hitT[j - 1] > t) {
        hitT[j] = hitT[j - 1];
        hitCos[j] = hitCos[j - 1];
        hitPart[j] = hitPart[j - 1];
        j--;
      }
      hitT[j] = t;
      hitCos[j] = min(abs(det) * uintBitsToFloat(t1.w), 1.0);
      hitPart[j] = t0.w;
      hitCount++;
    }
  }
  return true;
}

// leave takes the exit of the crossing that starts at hit i off the list and gives its distance.
float leave(int i) {
  for (int j = i + 1; j < hitCount; j++) {
    if (hitPart[j] != hitPart[i]) continue;
    hitPart[j] = NONE;
    if (hitT[j] - hitT[i] >= SAME) return hitT[j];
  }
  return hitT[i];
}

// The mech value of a row of a part: 2 for the armour quality, 3 for the cap.
float mechOf(uint part, uint row, uint mech) {
  return uintBitsToFloat(at(parts, part * 4u + row)[mech]);
}

uint splash(vec3 o, float pen, uint to) {
  vec3 way = uintBitsToFloat(at(parts, to * 4u).xyz) - o;
  float dist = length(way);
  if (dist <= 1e-6) return 1u;
  if (!trace(o, way / dist, dist)) return FAILED;
  float armour = 0.0;
  for (int i = 0; i < hitCount; i++) {
    uint k = hitPart[i];
    if (k == NONE) continue;
    float chord = leave(i) - hitT[i];
    uint flags = at(parts, k * 4u).w;
    if (k == to || (flags & MODULE) != 0u) continue;
    float thick = uintBitsToFloat(at(parts, k * 4u + 1u).x) / max(hitCos[i], MIN_COS);
    if ((flags & SOLID) != 0u && chord * 1000.0 > 0.05) thick = chord * 1000.0;
    armour += min(mechOf(k, 2u, SPLASH) * thick, mechOf(k, 3u, SPLASH));
    if (armour >= pen) return 0u;
  }
  return 1u;
}

void fragment(vec3 o, float range, vec4 g, uint src, uint mech, vec3 d) {
  float pen0 = g.x, pen1 = g.y, dmg0 = g.z, dmg1 = g.w;
  if (!trace(o, d, range)) {
    out0.x = FAILED;
    return;
  }
  uint found[MAX_MODULES];
  float damage[MAX_MODULES];
  int n = 0;
  float used = 0.0;
  for (int i = 0; i < hitCount; i++) {
    uint k = hitPart[i];
    if (k == NONE) continue;
    float chord = leave(i) - hitT[i];
    if (k == src) continue;
    uint flags = at(parts, k * 4u).w;
    vec3 part = uintBitsToFloat(at(parts, k * 4u + 1u).xyz); // thickness, through, restrain
    bool isModule = (flags & MODULE) != 0u;
    float charge = mechOf(k, 2u, mech);
    if ((flags & SOLID) != 0u && chord * 1000.0 > 0.05) charge *= chord * 1000.0;
    else if (isModule) charge *= part.x;
    else charge *= part.x / max(hitCos[i], MIN_COS);
    charge = min(charge, mechOf(k, 3u, mech));
    float cost = max(charge, part.y);
    float rem = pen0 + (pen1 - pen0) * min(1.0, hitT[i] / range) - used;
    if (rem <= 0.0) break;
    if (isModule) {
      float dmg = dmg1;
      if (pen1 > pen0) dmg = dmg0 + (dmg1 - dmg0) * clamp((rem - pen0) / (pen1 - pen0), 0.0, 1.0);
      if (rem < charge) dmg *= part.z;
      if (n == MAX_MODULES) {
        out0.x = FAILED;
        return;
      }
      found[n] = k;
      damage[n] = dmg;
      n++;
    }
    used += cost;
    if (cost > rem) break;
  }
  out0.x = uint(n);
  if (n > 0) {
    out0.y = found[0];
    out0.w = floatBitsToUint(damage[0]);
  }
  if (n > 1) {
    out0.y |= found[1] << 16;
    out1.x = floatBitsToUint(damage[1]);
  }
  if (n > 2) {
    out0.z = found[2];
    out1.y = floatBitsToUint(damage[2]);
  }
  if (n > 3) {
    out0.z |= found[3] << 16;
    out1.z = floatBitsToUint(damage[3]);
  }
}

void main() {
  out0 = uvec4(0);
  out1 = uvec4(0);
  uint i = uint(gl_FragCoord.y) * WIDTH + uint(gl_FragCoord.x);
  if (i >= count) return;
  uvec4 ray = at(rays, i);
  uvec4 g0 = at(groups, ray.w * 3u);
  uvec4 g1 = at(groups, ray.w * 3u + 1u);
  uvec4 g2 = at(groups, ray.w * 3u + 2u);
  vec3 o = uintBitsToFloat(g0.xyz);
  vec3 d = uintBitsToFloat(ray.xyz);
  if (g2.y == SPLASH) out0.x = splash(o, uintBitsToFloat(g1.x), uint(d.x));
  else fragment(o, uintBitsToFloat(g0.w), uintBitsToFloat(g1), g2.x, g2.y, d);
}
