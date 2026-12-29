// Package geom holds the collision nodes of a vehicle and traces rays through
// them with a bounding volume hierarchy.
package geom

import "math"

type Vec = [3]float64

// Tri is one triangle of a part.
type Tri struct {
	A, B, C Vec
	Part    int32
}

type tri struct {
	a, e1, e2, n Vec
	part         int32
}

type bvhNode struct {
	min, max Vec
	// Leaves: count > 0 triangles from first. Inner nodes: children first and right.
	first, count, right int32
}

// Mesh is a set of triangles with a bounding volume hierarchy.
type Mesh struct {
	tris     []tri
	nodes    []bvhNode
	Min, Max Vec
}

// Hit is one crossing of a ray with a triangle.
type Hit struct {
	T    float64
	Part int32
	// N is the unit normal of the triangle, turned against the ray.
	N Vec
	// Cos is |cos| of the angle between the ray and the normal.
	Cos float64
}

const leafSize = 4

// Build makes the hierarchy. Degenerate triangles are dropped.
func Build(in []Tri) *Mesh {
	m := &Mesh{tris: make([]tri, 0, len(in))}
	cent := make([]Vec, 0, len(in))
	for _, t := range in {
		e1, e2 := Sub(t.B, t.A), Sub(t.C, t.A)
		n := Cross(e1, e2)
		l := math.Sqrt(Dot(n, n))
		if l < 1e-12 {
			continue
		}
		m.tris = append(m.tris, tri{a: t.A, e1: e1, e2: e2, n: Scale(n, 1/l), part: t.Part})
		cent = append(cent, Vec{(t.A[0] + t.B[0] + t.C[0]) / 3, (t.A[1] + t.B[1] + t.C[1]) / 3, (t.A[2] + t.B[2] + t.C[2]) / 3})
	}
	if len(m.tris) == 0 {
		return m
	}
	order := make([]int32, len(m.tris))
	for i := range order {
		order[i] = int32(i)
	}
	boxes := make([][2]Vec, len(m.tris))
	for i, t := range m.tris {
		boxes[i][0], boxes[i][1] = empty()
		for _, p := range [3]Vec{t.a, Add(t.a, t.e1), Add(t.a, t.e2)} {
			for k := range 3 {
				boxes[i][0][k] = min(boxes[i][0][k], p[k])
				boxes[i][1][k] = max(boxes[i][1][k], p[k])
			}
		}
	}
	m.split(order, 0, cent, boxes)
	tris := make([]tri, len(order))
	for i, o := range order {
		tris[i] = m.tris[o]
	}
	m.tris = tris
	m.Min, m.Max = m.nodes[0].min, m.nodes[0].max
	return m
}

func empty() (Vec, Vec) {
	inf := math.Inf(1)
	return Vec{inf, inf, inf}, Vec{-inf, -inf, -inf}
}

func area(min, max Vec) float64 {
	d := Sub(max, min)
	return d[0]*d[1] + d[1]*d[2] + d[2]*d[0]
}

// split makes the node of order (a part of the global order, sorted in place)
// by a binned surface area heuristic. start is the index of order[0] in the global order.
func (m *Mesh) split(order []int32, start int32, cent []Vec, boxes [][2]Vec) int32 {
	idx := int32(len(m.nodes))
	m.nodes = append(m.nodes, bvhNode{})
	lo, hi := empty()
	cmin, cmax := empty()
	for _, o := range order {
		merge(&lo, &hi, &boxes[o][0], &boxes[o][1])
		merge(&cmin, &cmax, &cent[o], &cent[o])
	}
	m.nodes[idx].min, m.nodes[idx].max = lo, hi
	leaf := func() int32 {
		m.nodes[idx].first, m.nodes[idx].count = start, int32(len(order))
		return idx
	}
	if len(order) <= leafSize {
		return leaf()
	}
	const bins = 12
	bestCost, bestAxis, bestSplit := math.Inf(1), -1, 0
	for axis := range 3 {
		ext := cmax[axis] - cmin[axis]
		if ext <= 1e-12 {
			continue
		}
		var cnt [bins]int
		var bmin, bmax [bins]Vec
		for b := range bins {
			bmin[b], bmax[b] = empty()
		}
		for _, o := range order {
			b := min(int((cent[o][axis]-cmin[axis])/ext*bins), bins-1)
			cnt[b]++
			merge(&bmin[b], &bmax[b], &boxes[o][0], &boxes[o][1])
		}
		var right [bins]float64
		rmin, rmax := empty()
		n := 0
		for b := bins - 1; b > 0; b-- {
			n += cnt[b]
			merge(&rmin, &rmax, &bmin[b], &bmax[b])
			right[b] = float64(n) * area(rmin, rmax)
		}
		lmin, lmax := empty()
		n = 0
		for b := 0; b < bins-1; b++ {
			n += cnt[b]
			merge(&lmin, &lmax, &bmin[b], &bmax[b])
			if n == 0 || n == len(order) {
				continue
			}
			if c := float64(n)*area(lmin, lmax) + right[b+1]; c < bestCost {
				bestCost, bestAxis, bestSplit = c, axis, b
			}
		}
	}
	if bestAxis < 0 || bestCost >= float64(len(order))*area(lo, hi) && len(order) <= 2*leafSize {
		return leaf()
	}
	ext := cmax[bestAxis] - cmin[bestAxis]
	inLeft := func(o int32) bool {
		return min(int((cent[o][bestAxis]-cmin[bestAxis])/ext*bins), bins-1) <= bestSplit
	}
	i, j := 0, len(order)-1
	for i <= j {
		if inLeft(order[i]) {
			i++
		} else {
			order[i], order[j] = order[j], order[i]
			j--
		}
	}
	if i == 0 || i == len(order) {
		return leaf()
	}
	l := m.split(order[:i], start, cent, boxes)
	r := m.split(order[i:], start+int32(i), cent, boxes)
	m.nodes[idx].first, m.nodes[idx].right = l, r
	return idx
}

// merge grows the box a to hold the box b.
func merge(amin, amax, bmin, bmax *Vec) {
	for k := range 3 {
		if bmin[k] < amin[k] {
			amin[k] = bmin[k]
		}
		if bmax[k] > amax[k] {
			amax[k] = bmax[k]
		}
	}
}

// FlatNode is a node in single precision for a GPU. Count > 0 marks a leaf with
// the triangles from First. The children of an inner node are First and Right.
type FlatNode struct {
	Min   [3]float32
	First uint32
	Max   [3]float32
	Count uint32 // of an inner node: 0
	Right uint32
	_     [3]uint32
}

// FlatTri is a triangle in single precision for a GPU. InvArea is 1/|E1 x E2|.
type FlatTri struct {
	A       [3]float32
	Part    uint32
	E1      [3]float32
	InvArea float32
	E2      [3]float32
	_       float32
}

// Flat gives the hierarchy in single precision. The boxes get a margin for the rounding.
func (m *Mesh) Flat() ([]FlatNode, []FlatTri) {
	const margin = 2e-5 // m
	nodes, tris := make([]FlatNode, len(m.nodes)), make([]FlatTri, len(m.tris))
	for i, n := range m.nodes {
		f := &nodes[i]
		f.First, f.Count, f.Right = uint32(n.first), uint32(n.count), uint32(n.right)
		for k := range 3 {
			f.Min[k], f.Max[k] = float32(n.min[k]-margin), float32(n.max[k]+margin)
		}
	}
	for i, t := range m.tris {
		f := &tris[i]
		f.Part, f.InvArea = uint32(t.part), float32(1/Norm(Cross(t.e1, t.e2)))
		for k := range 3 {
			f.A[k], f.E1[k], f.E2[k] = float32(t.a[k]), float32(t.e1[k]), float32(t.e2[k])
		}
	}
	return nodes, tris
}

// Walk gives the crossings of a ray with a mesh in order, and visits no node
// behind the last crossing asked for.
type Walk struct {
	m      *Mesh
	o, d   Vec
	inv    Vec
	maxT   float64
	stack  []walkNode
	hits   []Hit // sorted by T, in the storage of the walk before
	passed int   // of hits: given by Next
}

type walkNode struct {
	node int32
	near float64 // no crossing in this node or in those below it in the stack is nearer
}

// Start puts the walk at the origin of the ray o + t d (d a unit vector, 0 < t < maxT).
func (w *Walk) Start(m *Mesh, o, d Vec, maxT float64) {
	w.m, w.o, w.d, w.maxT = m, o, d, maxT
	w.stack, w.hits, w.passed = w.stack[:0], w.hits[:0], 0
	for k := range 3 {
		if w.inv[k] = math.Inf(1); d[k] != 0 {
			w.inv[k] = 1 / d[k]
		}
	}
	if len(m.nodes) > 0 {
		if near, ok := w.slab(&m.nodes[0]); ok {
			w.stack = append(w.stack, walkNode{0, near})
		}
	}
}

// Next gives the next crossing, or false behind the last one.
func (w *Walk) Next() (Hit, bool) {
	for len(w.stack) > 0 {
		top := w.stack[len(w.stack)-1]
		if w.passed < len(w.hits) && w.hits[w.passed].T < top.near {
			break
		}
		w.stack = w.stack[:len(w.stack)-1]
		n := &w.m.nodes[top.node]
		if n.count > 0 {
			for i := n.first; i < n.first+n.count; i++ {
				if h, ok := w.m.tris[i].hit(&w.o, &w.d, w.maxT); ok {
					k := len(w.hits)
					w.hits = append(w.hits, h)
					for ; k > w.passed && w.hits[k-1].T > h.T; k-- {
						w.hits[k] = w.hits[k-1]
					}
					w.hits[k] = h
				}
			}
			continue
		}
		below := w.maxT
		if len(w.stack) > 0 {
			below = w.stack[len(w.stack)-1].near
		}
		a, b := n.first, n.right
		ta, oka := w.slab(&w.m.nodes[a])
		tb, okb := w.slab(&w.m.nodes[b])
		if oka && okb && ta < tb {
			a, b, ta, tb = b, a, tb, ta
		}
		if oka {
			below = min(below, ta)
			w.stack = append(w.stack, walkNode{a, below})
		}
		if okb {
			w.stack = append(w.stack, walkNode{b, min(below, tb)})
		}
	}
	if w.passed == len(w.hits) {
		return Hit{}, false
	}
	w.passed++
	return w.hits[w.passed-1], true
}

// slab tells whether the ray meets the box of a node, and gives the distance,
// less a margin for the rounding. A ray in the plane of a face gives NaN, which cuts nothing.
func (w *Walk) slab(n *bvhNode) (float64, bool) {
	t0, t1 := 0.0, w.maxT
	for k := range 3 {
		a := (n.min[k] - w.o[k]) * w.inv[k]
		b := (n.max[k] - w.o[k]) * w.inv[k]
		if a > b {
			a, b = b, a
		}
		// The min and max builtins are slow function calls on wasm.
		if a > t0 {
			t0 = a
		}
		if b < t1 {
			t1 = b
		}
	}
	return t0 - 1e-9, t0 <= t1
}

// Möller-Trumbore, both faces.
func (t *tri) hit(o, d *Vec, maxT float64) (Hit, bool) {
	p := Cross(*d, t.e2)
	det := Dot(t.e1, p)
	if math.Abs(det) < 1e-14 {
		return Hit{}, false
	}
	inv := 1 / det
	s := Sub(*o, t.a)
	u := Dot(s, p) * inv
	if u < 0 || u > 1 {
		return Hit{}, false
	}
	q := Cross(s, t.e1)
	v := Dot(*d, q) * inv
	if v < 0 || u+v > 1 {
		return Hit{}, false
	}
	tt := Dot(t.e2, q) * inv
	if tt <= 1e-9 || tt >= maxT {
		return Hit{}, false
	}
	n := t.n
	c := Dot(n, *d)
	if c > 0 {
		n = Scale(n, -1)
	} else {
		c = -c
	}
	return Hit{T: tt, Part: t.part, N: n, Cos: min(c, 1)}, true
}

func Add(a, b Vec) Vec              { return Vec{a[0] + b[0], a[1] + b[1], a[2] + b[2]} }
func Sub(a, b Vec) Vec              { return Vec{a[0] - b[0], a[1] - b[1], a[2] - b[2]} }
func Scale(a Vec, s float64) Vec    { return Vec{a[0] * s, a[1] * s, a[2] * s} }
func Dot(a, b Vec) float64          { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2] }
func Norm(a Vec) float64            { return math.Sqrt(Dot(a, a)) }
func Normalize(a Vec) Vec           { return Scale(a, 1/Norm(a)) }
func Along(o, d Vec, t float64) Vec { return Add(o, Scale(d, t)) }
func Cross(a, b Vec) Vec {
	return Vec{a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]}
}
