package sim

import (
	"math"

	"shotdb/dm"
	"shotdb/geom"
)

type vec = geom.Vec

// span is one part crossed by a ray: entry and exit distance, the entry face normal (against the ray) and |cos|.
type span struct {
	part    int32
	in, out float64
	n       vec
	cos     float64
}

// sample is one shot line: from o along d, with the parts it crosses. dir
// numbers the shot direction of the line in its view.
type sample struct {
	o, d  vec
	spans []span
	dir   int
}

// target is what the simulation keeps of a vehicle: its mesh, parts and shot lines.
type target struct {
	v      *dm.Vehicle
	mesh   *geom.Mesh
	nodes  []geom.Node
	fuse   []fuseNode // set for a round with a proximity fuse
	parts  []*dm.Part // by mesh part index
	solid  []bool     // the node's SOLID flag: charged by the chord
	center []vec      // part centres
	length float64    // m traced along a shot line
	sample Sample
	views  [][]sample // one list per view, in Views order
	crew   []int32    // crew parts by mesh index, with counts
	count  []int
	byName map[string]int32
}

func (t *target) index(name string) int32 {
	if i, ok := t.byName[name]; ok {
		return i
	}
	return -1
}

func newTarget(v *dm.Vehicle, nodes []geom.Node, s Sample) *target {
	t := &target{v: v, nodes: nodes, sample: s, byName: map[string]int32{}}
	count := 0
	for _, n := range nodes {
		count += len(n.Tris)
	}
	tris := make([]geom.Tri, 0, count)
	for i, n := range nodes {
		t.byName[n.Name] = int32(i)
		t.parts = append(t.parts, v.Parts[n.Name])
		t.solid = append(t.solid, n.Flags&geom.FlagSolid != 0)
		var c vec
		for _, p := range n.Verts {
			for k := range 3 {
				c[k] += float64(p[k]) / float64(len(n.Verts))
			}
		}
		t.center = append(t.center, c)
		at := func(k uint32) vec { p := n.Verts[k]; return vec{float64(p[0]), float64(p[1]), float64(p[2])} }
		for _, tr := range n.Tris {
			tris = append(tris, geom.Tri{A: at(tr[0]), B: at(tr[1]), C: at(tr[2]), Part: int32(i)})
		}
	}
	t.mesh = geom.Build(tris)
	t.length = geom.Norm(geom.Sub(t.mesh.Max, t.mesh.Min)) + 2
	for _, c := range v.Crew {
		if i := t.index(c.Part); i >= 0 {
			t.crew = append(t.crew, i)
			t.count = append(t.count, c.Count)
		}
	}
	t.views = t.lines(s.Elevations)
	return t
}

// lines gives the shot lines of each view at some elevations.
func (t *target) lines(elevations []float64) [][]sample {
	var views [][]sample
	for _, b := range t.sample.Bearings {
		views = append(views, t.viewLines(b, elevations, t.sample.PerDir))
	}
	return views
}

// raised gives the shot lines of a missile that flies above the line of sight by up, m.
func (t *target) raised(views [][]sample, up float64) [][]sample {
	var r partWalk
	out := make([][]sample, len(views))
	for i, lines := range views {
		for _, l := range lines {
			l.o = geom.Add(l.o, geom.Scale(above(l.d), up))
			l.spans = r.spans(t, l.o, l.d, t.length)
			out[i] = append(out[i], l)
		}
	}
	return out
}

// above is the direction at right angles to d that points up.
func above(d vec) vec {
	return geom.Cross(d, geom.Normalize(geom.Cross(vec{0, 1, 0}, d)))
}

// partWalk gives the parts that a ray crosses, by entry. A part's crossings
// pair up in order (in, out); a lone last crossing is a zero length span. It
// goes on along the ray only as far as it must. Its storage is used again by the next ray.
type partWalk struct {
	t     *target
	walk  geom.Walk
	ahead []geom.Hit // crossings from the walk that wait, from next on
	next  int
	open  []geom.Hit // the entries of the parts that the ray is in
}

func (r *partWalk) start(t *target, o, d vec, maxT float64) {
	r.t, r.ahead, r.next, r.open = t, r.ahead[:0], 0, r.open[:0]
	r.walk.Start(t.mesh, o, d, maxT)
}

// span gives the next part. With all, or for a part charged by its chord, it
// also looks for the exit; else out is in.
func (r *partWalk) span(all bool) (span, bool) {
entries:
	for {
		if r.next == len(r.ahead) {
			h, ok := r.walk.Next()
			if !ok {
				return span{}, false
			}
			r.ahead, r.next = append(r.ahead[:0], h), 0
		}
		h := r.ahead[r.next]
		r.next++
		for i, e := range r.open {
			if e.Part != h.Part {
				continue
			}
			if !same(e, h) {
				r.open[i] = r.open[len(r.open)-1]
				r.open = r.open[:len(r.open)-1]
			}
			continue entries
		}
		r.open = append(r.open, h)
		sp := span{part: h.Part, in: h.T, out: h.T, n: h.N, cos: h.Cos}
		if !all && !r.t.chord(h.Part) {
			return sp, true
		}
		for i := r.next; ; i++ {
			if i == len(r.ahead) {
				x, ok := r.walk.Next()
				if !ok {
					return sp, true
				}
				r.ahead = append(r.ahead, x)
			}
			if x := r.ahead[i]; x.Part == h.Part && !same(h, x) {
				sp.out = x.T
				return sp, true
			}
		}
	}
}

// same tells whether two crossings of a part are one: a ray through a shared
// edge or vertex hits both triangles at the same distance.
func same(entry, h geom.Hit) bool { return h.T-entry.T < 1e-6 }

// chord tells whether a part is charged by the chord of the ray.
func (t *target) chord(part int32) bool { return t.solid[part] && !t.parts[part].IgnoreSolid }

// spans gives all parts that a ray crosses.
func (r *partWalk) spans(t *target, o, d vec, maxT float64) []span {
	var out []span
	r.start(t, o, d, maxT)
	for {
		sp, ok := r.span(true)
		if !ok {
			return out
		}
		out = append(out, sp)
	}
}

// Cells across the larger side of the silhouette, in the grid of each shot direction.
const gridCells = 28

// Sample sets the shot lines of a target. In each view, each bearing and each
// elevation give one shot direction, and each direction keeps PerDir lines.
type Sample struct {
	Bearings   [][]float64 // per view, in Views order: degrees from the nose
	Elevations []float64   // degrees down from the horizontal
	PerDir     int
}

// Lines gives the shot lines of one round. A direction that hits the vehicle
// in fewer grid cells than PerDir keeps fewer lines.
func (s Sample) Lines() int {
	n := 0
	for _, b := range s.Bearings {
		n += len(b) * len(s.Elevations) * s.PerDir
	}
	return n
}

var (
	baseBearings = [][]float64{{-20, 0, 20}, {-100, -80, 80, 100}, {160, 180, 200}}
	fineBearings = [][]float64{{-20, -10, 0, 10, 20}, {-100, -90, -80, 80, 90, 100}, {160, 170, 180, 190, 200}}
)

// Samples are the steps of the shot count, the fewest lines first.
var Samples = []Sample{
	{baseBearings, []float64{3}, 4},
	{baseBearings, []float64{0, 6}, 4},
	{baseBearings, []float64{0, 6}, 8},
	{fineBearings, []float64{0, 3, 6}, 8},
	{fineBearings, []float64{0, 3, 6}, 16},
}

// DefaultSample is the index in Samples of the default step: 160 lines.
const DefaultSample = 2

// viewLines picks shot lines for a view: for each bearing and elevation, a grid
// over the silhouette, of which the cells that hit the vehicle are taken at an
// even stride.
func (t *target) viewLines(bearings, elevations []float64, perDir int) []sample {
	var out []sample
	var r partWalk
	mid := geom.Scale(geom.Add(t.mesh.Min, t.mesh.Max), 0.5)
	dir := 0
	for _, b := range bearings {
		for _, e := range elevations {
			dir++
			br, er := b*math.Pi/180, e*math.Pi/180
			// The shooter sits at this bearing from the nose (+x), toward +z for a positive one.
			from := vec{math.Cos(br) * math.Cos(er), math.Sin(er), math.Sin(br) * math.Cos(er)}
			d := geom.Scale(from, -1)
			u := geom.Normalize(geom.Cross(vec{0, 1, 0}, d))
			w := geom.Cross(d, u)
			umin, umax, wmin, wmax := math.Inf(1), math.Inf(-1), math.Inf(1), math.Inf(-1)
			for k := range 8 {
				// Corner k of the bounding box: bit a of k picks the high side on axis a.
				c := t.mesh.Min
				for a := range 3 {
					if k>>a&1 == 1 {
						c[a] = t.mesh.Max[a]
					}
				}
				v := geom.Sub(c, mid)
				umin, umax = math.Min(umin, geom.Dot(v, u)), math.Max(umax, geom.Dot(v, u))
				wmin, wmax = math.Min(wmin, geom.Dot(v, w)), math.Max(wmax, geom.Dot(v, w))
			}
			step := math.Max(umax-umin, wmax-wmin) / gridCells
			var hit []vec
			for a := umin + step/2; a < umax; a += step {
				for c := wmin + step/2; c < wmax; c += step {
					o := geom.Add(geom.Add(mid, geom.Scale(from, t.length/2)), geom.Add(geom.Scale(u, a), geom.Scale(w, c)))
					r.walk.Start(t.mesh, o, d, t.length)
					if _, ok := r.walk.Next(); ok {
						hit = append(hit, o)
					}
				}
			}
			n := min(perDir, len(hit))
			for i := range n {
				// Centre of each of n equal runs of the hit cells.
				o := hit[(2*i+1)*len(hit)/(2*n)]
				out = append(out, sample{o: o, d: d, spans: r.spans(t, o, d, t.length), dir: dir})
			}
		}
	}
	return out
}
