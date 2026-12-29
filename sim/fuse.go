package sim

import (
	"cmp"
	"math"
	"slices"

	"shotdb/geom"
)

// fuseTick is the time step in which the game moves a missile and checks its fuse, s.
const fuseTick = 1.0 / 48

// fuseNode is a collision node as the proximity fuse reads it.
type fuseNode struct {
	min, max vec
	tris     [][3]vec
	normals  []vec // outward
}

// fuseNodes gives the nodes in the order in which the game traces them: the largest bounding box first.
func fuseNodes(nodes []geom.Node) []fuseNode {
	var out []fuseNode
	for _, n := range nodes {
		f := fuseNode{min: vec{math.Inf(1), math.Inf(1), math.Inf(1)}, max: vec{math.Inf(-1), math.Inf(-1), math.Inf(-1)}}
		for _, t := range n.Tris {
			var c [3]vec
			for k, i := range t {
				for a := range 3 {
					c[k][a] = float64(n.Verts[i][a])
					f.min[a], f.max[a] = math.Min(f.min[a], c[k][a]), math.Max(f.max[a], c[k][a])
				}
			}
			normal := geom.Cross(geom.Sub(c[2], c[0]), geom.Sub(c[1], c[0]))
			if geom.Norm(normal) == 0 {
				continue
			}
			f.tris = append(f.tris, c)
			f.normals = append(f.normals, geom.Normalize(normal))
		}
		out = append(out, f)
	}
	slices.SortStableFunc(out, func(a, b fuseNode) int {
		return cmp.Compare(geom.Norm(geom.Sub(b.max, b.min)), geom.Norm(geom.Sub(a.max, a.min)))
	})
	return out
}

// near tells whether the box about a path from p, grown by r, meets the box lo to hi.
func near(p, d vec, length, r float64, lo, hi vec) bool {
	for a := range 3 {
		q := p[a] + d[a]*length
		if math.Max(p[a], q)+r < lo[a] || math.Min(p[a], q)-r > hi[a] {
			return false
		}
	}
	return true
}

// proximity gives the distance along a line at which the proximity fuse fires.
// In each step the game sweeps a sphere of the fuse radius along the path and takes
// one contact with the vehicle. The fuse fires when the missile is abeam of
// the contact in that step, or already past it.
func (s *shot) proximity(o, d vec) (float64, bool) {
	f := s.sh.Fuse
	step := s.sh.speed * fuseTick
	launch := s.t.length/2 - s.opts.Range // the line starts half its length before the middle of the target
	for x := -step * s.rng.Float64(); x < s.t.length; x += step {
		if x-launch < f.Arm {
			continue
		}
		p := geom.Along(o, d, x)
		first, at, found := step, vec{}, false
		for _, n := range s.t.fuse {
			if !near(p, d, first, f.Radius, n.min, n.max) {
				continue
			}
			if t, c, ok := n.touch(p, d, first, f.Radius); ok {
				first, at, found = t, c, true
				if t < 1e-6 {
					break
				}
			}
		}
		if !found {
			continue
		}
		if along := math.Max(0, geom.Dot(geom.Sub(at, p), d)); along < step {
			return x + along, true
		}
	}
	return 0, false
}

// touch sweeps a sphere from p along d for at most limit. After each contact, only a
// triangle with an earlier contact nearer to the path can take its place, as in the game.
func (n *fuseNode) touch(p, d vec, limit, radius float64) (float64, vec, bool) {
	var at vec
	found := false
	for i, c := range n.tris {
		facing := geom.Dot(n.normals[i], d)
		if facing > -0.001 {
			continue
		}
		var lo, hi vec
		for a := range 3 {
			lo[a], hi[a] = min(c[0][a], c[1][a], c[2][a]), max(c[0][a], c[1][a], c[2][a])
		}
		if !near(p, d, limit, radius, lo, hi) {
			continue
		}
		t, q, ok := sweep(p, d, c, n.normals[i], facing, limit, radius)
		if !ok {
			continue
		}
		rel := geom.Sub(q, p)
		if off := geom.Norm(geom.Sub(rel, geom.Scale(d, geom.Dot(rel, d)))); off < radius {
			limit, radius, at, found = t, off, q, true
		}
	}
	return limit, at, found
}

// sweep gives the first contact of a moving sphere with the face, the corners or the edges of a triangle.
func sweep(p, d vec, c [3]vec, normal vec, facing, limit, radius float64) (float64, vec, bool) {
	var at vec
	found := false
	h := geom.Dot(geom.Sub(p, c[0]), normal)
	if h < -radius {
		return 0, at, false
	}
	if t := math.Max(h-radius, 0) / -facing; t < limit {
		q := geom.Along(p, d, h/-facing)
		if h < 0 {
			q = geom.Along(p, normal, -h)
		}
		if inside(q, c, normal) {
			limit, at, found = t, q, true
		}
	}
	for _, v := range c {
		m := geom.Sub(v, p)
		b, k := geom.Dot(m, d), geom.Dot(m, m)-radius*radius
		t := 0.0
		if k >= 0 {
			if b < 0 || b*b < k {
				continue
			}
			t = b - math.Sqrt(b*b-k)
		}
		if t < limit {
			limit, at, found = t, v, true
		}
	}
	for i := range 3 {
		a := geom.Sub(c[i], p)
		e := geom.Sub(c[(i+1)%3], c[i])
		length := geom.Norm(e)
		if length == 0 {
			continue
		}
		e = geom.Scale(e, 1/length)
		// The motion and the edge, seen along the edge.
		dp := geom.Sub(d, geom.Scale(e, geom.Dot(d, e)))
		ap := geom.Sub(a, geom.Scale(e, geom.Dot(a, e)))
		dd, b := geom.Dot(dp, dp), geom.Dot(ap, dp)
		disc := b*b - dd*(geom.Dot(ap, ap)-radius*radius)
		if dd < 1e-9 || disc < 0 {
			continue
		}
		t := (b - math.Sqrt(disc)) / dd
		if t < -radius || h < 0 && t < 0 {
			continue
		}
		along := geom.Dot(geom.Sub(geom.Scale(d, t), a), e)
		if along < 0 || along > length {
			continue
		}
		if h < 0 {
			t = 0
		}
		if t = math.Max(t, 0); t < limit {
			limit, at, found = t, geom.Along(c[i], e, along), true
		}
	}
	return limit, at, found
}

// inside tells whether a point of the triangle's plane is in the triangle. The normal is (c2-c0) x (c1-c0).
func inside(q vec, c [3]vec, normal vec) bool {
	for i := range 3 {
		if geom.Dot(geom.Cross(geom.Sub(q, c[i]), geom.Sub(c[(i+1)%3], c[i])), normal) < 0 {
			return false
		}
	}
	return true
}
