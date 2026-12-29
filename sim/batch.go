package sim

import (
	"math"

	"shotdb/geom"
)

// The leaf rays (fragments and splash) draw no random numbers, and their
// results only become damage messages. So a batch records the leaf rays of
// many shots, a Tracer traces all of them at once, and each shot then builds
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

// Tracer traces the leaf rays of one target. The results are valid until the next call.
type Tracer interface {
	Trace(groups []RayGroup, rays []Ray) ([]RayResult, []RayHit, error)
}

// deferred is a message, or a set of messages, that waits for ray results.
type deferred struct {
	kind   deferKind
	f      fragment // of a throw
	ray, n int      // its rays
	// Of a splash ray: the part and the damage. Of a blast: the TNT equivalent in amount.
	part   int32
	amount float64
	at     vec
}

type deferKind uint8

const (
	deferThrow deferKind = iota
	deferSplash
	deferBurst // marks the first message of a burst
	deferBlast
)

const deferKindName = "deferred" // the kind of a message whose part is an index in batch.deferred

type batch struct {
	t        *target
	groups   []RayGroup
	rays     []Ray
	deferred []deferred
	results  []RayResult
	hits     []RayHit
	msgs     []message
	hitBuf   []geom.Hit
	leaf     []span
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

func (b *batch) wait(s *shot, d deferred) {
	s.msgs = append(s.msgs, message{part: int32(len(b.deferred)), kind: deferKindName})
	b.deferred = append(b.deferred, d)
}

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
		if m.kind != deferKindName {
			s.msgs = append(s.msgs, m)
			continue
		}
		switch d := &b.deferred[m.part]; d.kind {
		case deferThrow:
			var agg []partDamage
			for i := d.ray; i < d.ray+d.n; i++ {
				agg = b.fragment(s, i, d.f, agg)
			}
			s.land(d.f, agg)
		case deferSplash:
			if b.splash(s, d) {
				s.hit(d.part, "explosion", d.amount, 1)
			}
		case deferBurst:
			burst = len(s.msgs)
		case deferBlast:
			s.blast(d.at, d.amount, burst)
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
		s.hits, s.leaf = b.hitBuf, b.leaf
		agg = s.fly(f, agg)
		b.hitBuf, b.leaf = s.hits, s.leaf
		return agg
	}
	for _, h := range b.hits[r.First : r.First+r.N] {
		agg = addDamage(agg, int32(h.Part), float64(h.Amount)*f.weight)
	}
	return agg
}

func (b *batch) splash(s *shot, d *deferred) bool {
	if n := b.results[d.ray].N; n != RayFailed {
		return n == 1
	}
	s.hits, s.leaf = b.hitBuf, b.leaf
	ok := s.clear(d.at, d.part, d.f.pen0, "explosion")
	b.hitBuf, b.leaf = s.hits, s.leaf
	return ok
}

// fireBatch fires the requests of each volley, with one Trace for all of them.
// The shots of fired have their messages; each may be asked for once.
func fireBatch(vs []*volley, requests func(*volley) []request, tr Tracer) (fired func(v, i int) *shot, err error) {
	b := &batch{t: vs[0].t}
	shots := make([][]*shot, len(vs))
	for k, v := range vs {
		for _, q := range requests(v) {
			x := v.shot(q)
			x.batch, x.hits = b, b.hitBuf
			x.run(*q.line)
			b.hitBuf = x.hits
			shots[k] = append(shots[k], x)
		}
	}
	if len(b.rays) > 0 {
		if b.results, b.hits, err = tr.Trace(b.groups, b.rays); err != nil {
			return nil, err
		}
	}
	return func(v, i int) *shot {
		x := shots[v][i]
		b.settle(x)
		return x
	}, nil
}
