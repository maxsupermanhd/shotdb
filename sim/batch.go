package sim

import (
	"math"
	"sync"

	"shotdb/geom"
)

// The leaf rays (fragments and splash) draw no random numbers, and their
// results only become damage messages. So a batch records the leaf rays of
// many shots, a Tracer traces them at once, and each shot then builds
// its messages in the same order as on the CPU path. The layouts of
// RayPart, RayGroup, Ray, geom.FlatNode and geom.FlatTri match web/src/rays.glsl and web/src/rays.wgsl.

// RayPart is what a leaf ray reads of a part. The arrays go by damage type, see mechs.
type RayPart struct {
	Center                       [3]float32
	Flags                        uint32 // partModule, partSolid
	Thickness, Through, Restrain float32
	_                            float32
	Q, Cap                       [4]float32
}

const (
	partModule = 1
	partSolid  = 2 // charged by the chord
)

var mechs = [3]string{"secondaryShatter", "shatter", "explosion"}

// RayGroup is what the rays of one throw or one burst share.
type RayGroup struct {
	O          [3]float32
	Range      float32
	Pen0, Pen1 float32
	Dmg0, Dmg1 float32
	From       int32
	Mech       uint32 // index in mechs; explosion for the splash rays of a burst
	_          [2]uint32
}

// Ray is a leaf ray: the direction of a fragment, or a splash ray to the
// centre of part To.
type Ray struct {
	D     [3]float32
	Group uint32
}

// Scene is the collision model and the parts of a target.
type Scene struct {
	Nodes []geom.FlatNode
	Tris  []geom.FlatTri
	Parts []RayPart
}

// RayResult is the result of a ray. N is the count of modules that a
// fragment damages, or 1 when a splash ray reaches its part, or RayFailed
// when the tracer cannot give a result. The modules are in Hits from First.
type RayResult struct{ First, N uint32 }

const RayFailed = math.MaxUint32

// RayHit is the damage of one fragment to one module.
type RayHit struct {
	Part   uint32
	Amount float32
}

// Tracer traces the leaf rays of one target. It can put the results in the storage of the given slices.
type Tracer interface {
	Trace(groups []RayGroup, rays []Ray, results []RayResult, hits []RayHit) ([]RayResult, []RayHit, error)
}

// The messages that wait for ray results have one of these kinds. Their part
// is an index in batch.throws or batch.blasts.
const (
	waitThrow = "wait throw"
	waitBurst = "wait burst" // marks the first message of a burst
	waitBlast = "wait blast" // the splash and the overpressure of a burst
)

type throw struct {
	f      fragment
	ray, n int
}

type blast struct {
	at     vec
	tnt    float64
	pen    float64
	ray, n int // the splash rays, one for each entry of batch.splash from first
	first  int
}

type splash struct {
	part   int32
	amount float64
}

type batch struct {
	groups  []RayGroup
	rays    []Ray
	throws  []throw
	blasts  []blast
	splash  []splash
	results []RayResult
	hits    []RayHit
	msgs    []message
	walk    partWalk // of the rays that stay on the CPU
	ready   []firedShot
}

type firedShot struct {
	v, i int // request i of volley v
	shot *shot
}

// batches keeps the buffers for the next target: wasm memory never shrinks, and new buffers for each target make it grow.
// A sync.Pool would lose them to the garbage collector.
var batches struct {
	sync.Mutex
	free []*batch
}

func takeBatch() *batch {
	batches.Lock()
	defer batches.Unlock()
	n := len(batches.free)
	if n == 0 {
		return &batch{}
	}
	b := batches.free[n-1]
	batches.free = batches.free[:n-1]
	return b
}

func giveBatch(b *batch) {
	clear(b.ready[:cap(b.ready)])
	b.walk = partWalk{} // it holds the target
	batches.Lock()
	defer batches.Unlock()
	batches.free = append(batches.free, b)
}

func (t *target) scene() *Scene {
	s := &Scene{}
	s.Nodes, s.Tris = t.mesh.Flat()
	for i, p := range t.parts {
		r := RayPart{Center: single(t.center[i]), Thickness: float32(p.Thickness), Through: float32(p.Through), Restrain: float32(p.Restrain)}
		if p.Module {
			r.Flags |= partModule
		}
		if t.solid[i] && !p.IgnoreSolid {
			r.Flags |= partSolid
		}
		for k, m := range mechs {
			r.Q[k], r.Cap[k] = float32(p.Q(m)), float32(math.Min(p.Cap(m), 1e30))
		}
		s.Parts = append(s.Parts, r)
	}
	return s
}

func single(v vec) [3]float32 { return [3]float32{float32(v[0]), float32(v[1]), float32(v[2])} }

func (b *batch) group(f *fragment, mech uint32) {
	b.groups = append(b.groups, RayGroup{
		O: single(f.o), Range: float32(f.rng), Pen0: float32(f.pen0), Pen1: float32(f.pen1),
		Dmg0: float32(f.dmg0), Dmg1: float32(f.dmg1), From: f.from, Mech: mech,
	})
}

// ray adds a ray to the last group.
func (b *batch) ray(d [3]float32) {
	b.rays = append(b.rays, Ray{D: d, Group: uint32(len(b.groups) - 1)})
}

// settle builds the messages of a shot from the ray results.
func (b *batch) settle(s *shot) {
	recorded := s.msgs
	s.batch, s.msgs = nil, b.msgs[:0]
	burst := 0
	for _, m := range recorded {
		switch m.kind {
		case waitThrow:
			w := &b.throws[m.part]
			var agg []partDamage
			for i := w.ray; i < w.ray+w.n; i++ {
				agg = b.fragment(s, i, w.f, agg)
			}
			s.land(w.f, agg)
		case waitBurst:
			burst = len(s.msgs)
		case waitBlast:
			w := &b.blasts[m.part]
			for k := range w.n {
				if x := b.splash[w.first+k]; b.reached(s, w, w.ray+k, x.part) {
					s.hit(x.part, "explosion", x.amount, 1)
				}
			}
			s.blast(w.at, w.tnt, burst)
		default:
			s.msgs = append(s.msgs, m)
		}
	}
	b.msgs = s.msgs
}

func (b *batch) fragment(s *shot, i int, f fragment, agg []partDamage) []partDamage {
	r := b.results[i]
	if r.N == RayFailed {
		for k, x := range b.rays[i].D {
			f.d[k] = float64(x)
		}
		return s.fly(f, agg)
	}
	for _, h := range b.hits[r.First : r.First+r.N] {
		agg = addDamage(agg, int32(h.Part), float64(h.Amount)*f.weight)
	}
	return agg
}

func (b *batch) reached(s *shot, w *blast, ray int, part int32) bool {
	if n := b.results[ray].N; n != RayFailed {
		return n == 1
	}
	return s.clear(w.at, part, w.pen)
}

// A batch takes shots until it has this many rays or shots. The rays of a
// target can be hundreds of times more: a fast gun has over 100 follow-ups a line.
const (
	batchRays  = 128 << 10
	batchShots = 8 << 10
)

// fire gives the shots of the requests of each volley. The caller asks
// for them in order and can skip some. When it asks for a shot that no batch
// has, the shots from there on are the next batch. A shot is valid until the next call.
func (b *batch) fire(vs []*volley, requests func(*volley) []request, tr Tracer) (fired func(v, i int) (*shot, error)) {
	b.ready = b.ready[:0]
	var qs []request // of volley of
	of := -1
	next := 0
	load := func(v, i int) error {
		next = 0
		b.groups, b.rays, b.ready = b.groups[:0], b.rays[:0], b.ready[:0]
		b.throws, b.blasts, b.splash = b.throws[:0], b.blasts[:0], b.splash[:0]
		for ; v < len(vs); v, i = v+1, 0 {
			if of != v {
				qs, of = requests(vs[v]), v
			}
			for ; i < len(qs); i++ {
				if len(b.rays) >= batchRays || len(b.ready) == batchShots {
					break
				}
				x := vs[v].shot(qs[i])
				x.batch, x.ray = b, &b.walk
				x.run(*qs[i].line)
				b.ready = append(b.ready, firedShot{v, i, x})
			}
			if i < len(qs) {
				break
			}
		}
		if len(b.rays) == 0 {
			return nil
		}
		var err error
		b.results, b.hits, err = tr.Trace(b.groups, b.rays, b.results, b.hits)
		return err
	}
	return func(v, i int) (*shot, error) {
		for next < len(b.ready) && (b.ready[next].v != v || b.ready[next].i != i) {
			next++
		}
		if next == len(b.ready) {
			if err := load(v, i); err != nil {
				return nil, err
			}
		}
		x := b.ready[next].shot
		b.settle(x)
		return x, nil
	}
}
