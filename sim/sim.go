// Package sim decides shot results of one vehicle against another, with a
// 3D shot simulation on the target's collision model. See README.md, "What
// the simulation does", for what is taken from the game and what is not.
package sim

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"slices"
	"sort"
	"time"

	"shotdb/dm"
	"shotdb/geom"
)

// Views in result order, with their weight in the score. Sample gives the
// bearings of each view.
var Views = []struct {
	Name   string
	Weight float64
}{
	{"front", 0.5},
	{"side", 0.3},
	{"rear", 0.2},
}

type Outcome string

const (
	Kill     Outcome = "kill"
	Pen      Outcome = "pen"
	Shatter  Outcome = "shatter"
	Ricochet Outcome = "ricochet"
	NonPen   Outcome = "nonpen"
)

type Result struct {
	Shooter string       `json:"shooter"`
	Target  string       `json:"target"`
	Shell   *ShellInfo   `json:"shell"` // nil when the shooter has no usable gun
	Views   []ViewResult `json:"views"`
	Score   float64      `json:"score"`
	Ms      float64      `json:"ms"`              // time spent, all shells
	Shots   int          `json:"shots"`           // shots simulated, all shells
	Extra   int          `json:"extra,omitempty"` // follow-up and pair shots simulated, all shells
	// With round -1: the result of each round, by its index. The page keeps
	// them to show a single round later without a new simulation.
	Each []RoundResult `json:"each,omitempty"`
}

// RoundResult is the result of one round when Simulate fires all rounds.
// The same round fired alone gives the same views, score and shots.
type RoundResult struct {
	Views []ViewResult `json:"views"`
	Score float64      `json:"score"`
	Ms    float64      `json:"ms"`
	Shots int          `json:"shots"`
	Extra int          `json:"extra,omitempty"`
}

// ShellInfo is a round of the shooter. Index is its place in Rounds.
type ShellInfo struct {
	Index     int     `json:"index"`
	Name      string  `json:"name"`
	Gun       string  `json:"gun"`
	Type      string  `json:"type"`
	CaliberMm float64 `json:"caliber"`
	MassKg    float64 `json:"mass"`
	Speed     float64 `json:"speed"`           // m/s at the muzzle
	Count     int     `json:"count,omitempty"` // darts that hit together, when more than one
	Dive      float64 `json:"dive,omitempty"`  // degrees below the horizontal at the impact of a missile with a loft, on level ground
	Above     float64 `json:"above,omitempty"` // m above the line of sight, of a missile that flies over the target and fires down
	Short     bool    `json:"short,omitempty"` // a rocket that does not come as far as Options.Range: each shot is a NonPen
	PenMm     float64 `json:"pen"`             // flat penetration at Options.Range
	FillerKg  float64 `json:"filler"`
	Explosive string  `json:"explosive"`
	// Follow-up shots after the first on the same line: their count and the
	// time of the last one, and the time of the third shot. Zero for a guided round.
	FollowUps int     `json:"followUps,omitempty"`
	FollowSec float64 `json:"followSec,omitempty"`
	ThirdSec  float64 `json:"thirdSec,omitempty"`

	Detail *ShellDetail `json:"detail,omitempty"` // only from Rounds, so that a result does not hold it
}

type ViewResult struct {
	Name   string          `json:"name"`
	Counts map[Outcome]int `json:"counts"`
	Score  float64         `json:"score"`
	Plates []PlateInfo     `json:"plates"` // the armour parts met first most often
	Follow *Follow         `json:"follow,omitempty"`
}

// Follow counts the shots after the first in a view. See README.md, "Follow-up shots".
type Follow struct {
	Lines   int     `json:"lines,omitempty"`   // first shots that penetrate, damage crew and do not kill
	Kills   int     `json:"kills,omitempty"`   // of those, lines that a follow-up kills
	Shots   int     `json:"shots,omitempty"`   // sum over the kills of the follow-ups fired
	Seconds float64 `json:"seconds,omitempty"` // sum over the kills of the time to the kill

	Pairs     int `json:"pairs,omitempty"`     // two-shot combinations in one direction
	PairKills int `json:"pairKills,omitempty"` // of those, combinations that kill

	Silenced   int `json:"silenced,omitempty"`   // first shots after which the target cannot fire back
	Third      int `json:"third,omitempty"`      // of those, lines with a third shot before the target fires
	ThirdKills int `json:"thirdKills,omitempty"` // of those, lines killed by the second or third shot
}

// PlateInfo is an armour part the shell met first: in how many of the view's
// shots, and its mean charge (effective thickness) against the shell.
type PlateInfo struct {
	Name  string  `json:"name"`
	Mm    float64 `json:"mm"`
	Shots int     `json:"shots"`
}

// Options are the model choices that the user can change. DefaultOptions is the
// model that README.md gives. See README.md, "Model settings".
type Options struct {
	Range      float64 `json:"range"` // m from the shooter to the target
	FollowUps  bool    `json:"followUps"`
	Pairs      bool    `json:"pairs"`
	ReturnFire bool    `json:"returnFire"`
	Window     float64 `json:"window"`     // s after the first shot in which the follow-ups fall
	Stock      bool    `json:"stock"`      // a manual loader takes Tables.StockLoad times the best reload
	LastRound  bool    `json:"lastRound"`  // the first shot fires the last round of the magazine
	SeatChange float64 `json:"seatChange"` // s to take the gunner's seat; -1 for the game's value
	Override   bool    `json:"override"`   // a live secondGunnerDm crew part fires the gun for a dead gunner
	Drives     bool    `json:"drives"`     // a dead turret drive stops the gun
	Outside    bool    `json:"outside"`    // a module that the shell hits before it goes through a plate makes a pen
}

var DefaultOptions = Options{Range: 500, FollowUps: true, Pairs: true, ReturnFire: true, Window: 1.5, SeatChange: -1, Override: true, Drives: true, Outside: true}

// Limits holds the least and the most of each number of Options.
var Limits = struct {
	Range      [2]float64 `json:"range"`
	Window     [2]float64 `json:"window"`
	SeatChange [2]float64 `json:"seatChange"` // besides -1
}{Range: [2]float64{10, 5000}, Window: [2]float64{0, 10}, SeatChange: [2]float64{0, 60}}

// ParseOptions reads options JSON over DefaultOptions.
func ParseOptions(b []byte) (Options, error) {
	o := DefaultOptions
	if err := json.Unmarshal(b, &o); err != nil {
		return o, fmt.Errorf("options: %w", err)
	}
	return o, o.Check()
}

// Check tells whether the numbers are in range. Only -1 stands for the game's
// seat change, so that each model has one JSON for the key of the kept results.
func (o Options) Check() error {
	in := func(x float64, limit [2]float64) bool { return x >= limit[0] && x <= limit[1] }
	if l := Limits.Range; !in(o.Range, l) {
		return fmt.Errorf("options: range %g m is not in %g to %g m", o.Range, l[0], l[1])
	}
	if l := Limits.Window; !in(o.Window, l) {
		return fmt.Errorf("options: window %g s is not in %g to %g s", o.Window, l[0], l[1])
	}
	if l := Limits.SeatChange; o.SeatChange != -1 && !in(o.SeatChange, l) {
		return fmt.Errorf("options: seat change %g s is not -1 or in %g to %g s", o.SeatChange, l[0], l[1])
	}
	return nil
}

// Rounds lists the shooter's rounds at the range of o.
func Rounds(d *dm.Tables, a *dm.Vehicle, o Options) []ShellInfo {
	out := make([]ShellInfo, len(a.Shells))
	for k := range a.Shells {
		sh := newShell(d, &a.Shells[k], o)
		out[k] = sh.info(k)
		out[k].Detail = sh.detail(d, &a.Shells[k])
	}
	return out
}

func newShell(d *dm.Tables, g *dm.Shell, o Options) *shell {
	sh := &shell{count: 1}
	dist := o.Range
	if x := g.Darts; x != nil {
		if f := fly(g, dist, 0, x.After); !f.hit {
			g, sh.count = x.Dart, x.Count
			dist -= f.dist
			sh.spread = min(dartSide, dartOpening*fly(g, dist, 0, flightMax).t) / math.Sqrt(3)
		}
	}
	sh.Shell, sh.speed = g, impactSpeed(g, dist)
	sh.times, sh.follows = followTimes(d, g, o)
	sh.body = kineticPen(d, g, sh.speed, o.Range)
	sh.pen = sh.body
	if sh.speed <= 0 {
		sh.pen, sh.body = 0, 0
	} else if g.Cumulative > 0 {
		sh.pen = g.Cumulative
	}
	if g.Loft != nil {
		sh.dive = impactElevations(g, o.Range, []float64{0})[0]
	}
	return sh
}

func (sh *shell) info(index int) ShellInfo {
	g := sh.Shell
	in := ShellInfo{
		Index: index, Name: g.Label, Gun: g.Gun, Type: g.Type,
		Dive: sh.dive, CaliberMm: math.Round(g.Caliber*10000) / 10, MassKg: math.Round(g.Mass*1000) / 1000, Speed: math.Round(g.Speed),
		PenMm: math.Round(sh.pen*10) / 10, FillerKg: math.Round(g.ExplMass*10000) / 10000, Explosive: g.ExplType,
	}
	if sh.count > 1 {
		in.Count = sh.count
	}
	if g.Fuse != nil {
		in.Above = g.Fuse.Above
	}
	in.Short = sh.speed <= 0
	if n := sh.follows; n > 0 {
		in.FollowUps, in.FollowSec, in.ThirdSec = n, math.Round(sh.times[n-1]*1000)/1000, math.Round(sh.times[1]*1000)/1000
	}
	return in
}

// followTimes gives the times after the first shot of the next shots on the
// same line, and how many of them are follow-ups: the shots in o.Window, at
// least 1. It gives at least two times. Each barrel fires at its offset, then
// each 1/ShotFreq; after Cartridge shots it waits for the magazine. The
// magazine is full at the first shot, or holds only that round with o.LastRound.
func followTimes(d *dm.Tables, g *dm.Shell, o Options) ([]float64, int) {
	if g.ShotFreq <= 0 || g.Guided {
		return nil, 0
	}
	gap, reload := 1/g.ShotFreq, g.MagReload
	// A manual loader loads each round of a single-shot gun, and each magazine of a magazine gun.
	if o.Stock && !g.AutoLoader && d.StockLoad > 0 {
		if g.Cartridge > 1 {
			reload *= d.StockLoad
		} else {
			gap *= d.StockLoad
		}
	}
	fired := 0 // rounds of each magazine fired before the first shot
	if o.LastRound && g.Cartridge > 1 {
		fired = g.Cartridge - 1
	}
	offsets := g.Barrels
	if len(offsets) == 0 {
		offsets = []float64{0}
	}
	base := slices.Min(offsets)
	var times []float64
	for _, off := range offsets {
		at := off - base
		for k := 0; k < 3 || at <= o.Window; k++ {
			if k > 0 {
				at += gap
				if g.Cartridge > 1 && (k+fired)%g.Cartridge == 0 {
					at += math.Max(gap, reload) - gap
				}
			}
			times = append(times, at)
		}
	}
	slices.Sort(times)
	times = times[1:]
	n := 0
	for n < len(times) && times[n] <= o.Window {
		n++
	}
	n = max(n, 1)
	return times[:max(n, 2)], n
}

// Simulate fires the shooter a at the target v, on the target's collision
// nodes, along the shot lines of s. With round -1 it fires every round of the
// shooter and keeps the best, else only that round.
// With round -1 the result also holds the result of each round in Each.
func Simulate(d *dm.Tables, a, v *dm.Vehicle, nodes []geom.Node, round int, s Sample, o Options) (Result, error) {
	return SimulateWith(nil, d, a, v, nodes, round, s, o)
}

// SimulateWith is Simulate with the leaf rays traced by the Tracer that open
// gives for the target. A trace can hold rays of many rounds, so the
// time of each round is an equal share. With a nil open the CPU traces the rays.
func SimulateWith(open func(*Scene) (Tracer, error), d *dm.Tables, a, v *dm.Vehicle, nodes []geom.Node, round int, s Sample, o Options) (Result, error) {
	start := time.Now()
	if round >= len(a.Shells) {
		return Result{}, fmt.Errorf("%s has no round %d", a.ID, round)
	}
	if len(s.Bearings) != len(Views) {
		return Result{}, fmt.Errorf("the sample has %d views, not %d", len(s.Bearings), len(Views))
	}
	t := newTarget(v, nodes, s)
	var rounds []int
	for k := range a.Shells {
		if round < 0 || k == round {
			rounds = append(rounds, k)
		}
	}
	results := make([]Result, len(rounds))
	if open != nil && len(rounds) > 0 {
		at := time.Now()
		tr, err := open(t.scene())
		if err != nil {
			return Result{}, err
		}
		vs := make([]*volley, len(rounds))
		for i, k := range rounds {
			vs[i] = newVolley(d, k, &a.Shells[k], t, o)
		}
		b := batches.Get().(*batch)
		defer func() {
			clear(b.ready[:cap(b.ready)])
			batches.Put(b)
		}()
		fired := b.fire(vs, (*volley).firsts, tr)
		for i, v := range vs {
			if err := v.tally(func(q int) (*shot, error) { return fired(i, q) }); err != nil {
				return Result{}, err
			}
		}
		fired = b.fire(vs, (*volley).extras, tr)
		for i, v := range vs {
			if results[i], err = v.finish(func(q int) (*shot, error) { return fired(i, q) }); err != nil {
				return Result{}, err
			}
		}
		for i := range results {
			results[i].Ms = float64(time.Since(at).Microseconds()) / 1000 / float64(len(results))
		}
	} else {
		for i, k := range rounds {
			at := time.Now()
			var err error
			if results[i], err = newVolley(d, k, &a.Shells[k], t, o).shoot(); err != nil {
				return Result{}, err
			}
			results[i].Ms = float64(time.Since(at).Microseconds()) / 1000
		}
	}
	best := Result{}
	bestPen := -1.0
	shots, extra := 0, 0
	var each []RoundResult
	for _, r := range results {
		shots += r.Shots
		extra += r.Extra
		if round < 0 {
			each = append(each, RoundResult{Views: r.Views, Score: r.Score, Shots: r.Shots, Extra: r.Extra, Ms: math.Round(r.Ms*10) / 10})
		}
		if best.Shell == nil || r.Score > best.Score || (r.Score == best.Score && r.Shell.PenMm > bestPen) {
			best, bestPen = r, r.Shell.PenMm
		}
	}
	best.Shooter, best.Target, best.Shots, best.Extra, best.Each = a.ID, v.ID, shots, extra, each
	if best.Shell == nil {
		for _, view := range Views {
			best.Views = append(best.Views, ViewResult{Name: view.Name, Counts: map[Outcome]int{}})
		}
	}
	best.Ms = math.Round(float64(time.Since(start).Microseconds())/100) / 10
	return best, nil
}

// request is one shot to fire: its line and the stream of its random numbers.
type request struct {
	line   *sample
	stream uint64
}

// lineState is what the first shot on a line leaves for the shots after it.
type lineState struct {
	dmg             damage
	after           damage // copy of dmg for the pairs, when the first shot passes the gate
	alone           bool   // the first shot kills
	gated           bool
	silenced, third bool
	need            int // follow-ups to fire at most
}

type viewState struct {
	vr    ViewResult
	fl    Follow
	first map[int32]*PlateInfo
	lines []lineState
}

// volley is the shots of one round at a target. The first shots come from
// firsts and go to tally. Then the other shots come from extras and go to finish.
type volley struct {
	d     *dm.Tables
	t     *target
	o     Options
	sh    *shell
	seed  uint64
	r     Result
	lines [][]sample // the shot lines of each view: those of the target, or those of a missile that dives or flies over
	views []viewState
}

func newVolley(d *dm.Tables, index int, g *dm.Shell, t *target, o Options) *volley {
	v := &volley{d: d, t: t, o: o, sh: newShell(d, g, o), lines: t.views}
	if g.Loft != nil {
		v.lines = t.lines(impactElevations(g, o.Range, t.sample.Elevations))
	}
	if g.Fuse != nil {
		v.lines = t.raised(v.lines, g.Fuse.Above)
		if t.fuse == nil {
			t.fuse = fuseNodes(t.nodes)
		}
	}
	// FNV-1a of the round and the target.
	v.seed = 14695981039346656037
	for _, c := range []byte(g.Name + "/" + g.Type + "/" + t.v.ID) {
		v.seed = (v.seed ^ uint64(c)) * 1099511628211
	}
	info := v.sh.info(index)
	v.r.Shell = &info
	for vi, view := range Views {
		v.views = append(v.views, viewState{
			vr:    ViewResult{Name: view.Name, Counts: map[Outcome]int{}},
			first: map[int32]*PlateInfo{}, lines: make([]lineState, len(v.lines[vi])),
		})
	}
	return v
}

func (v *volley) shot(q request) *shot {
	return &shot{d: v.d, t: v.t, sh: v.sh, opts: v.o, rng: rand.New(rand.NewPCG(v.seed, q.stream))}
}

func (v *volley) firsts() []request {
	var out []request
	for vi, lines := range v.lines {
		for li := range lines {
			out = append(out, request{&lines[li], uint64(vi<<16 | li)})
		}
	}
	return out
}

// tally takes the first shots; fired gives the shot of request i of firsts.
func (v *volley) tally(fired func(i int) (*shot, error)) error {
	d, t, o, sh := v.d, v.t, v.o, v.sh
	n := 0
	for vi := range v.views {
		view := &v.views[vi]
		for li := range view.lines {
			x, err := fired(n)
			if err != nil {
				return err
			}
			n++
			l := &view.lines[li]
			l.dmg = newDamage()
			f := x.resolve(l.dmg)
			l.alone = f.destroyed
			if !f.destroyed {
				l.gated = (o.FollowUps || o.Pairs) && sh.follows > 0 && f.interior && t.crewHit(l.dmg)
				window := 0.0
				if o.ReturnFire {
					l.silenced, window = t.silenced(l.dmg, d, o)
				}
				l.third = l.silenced && sh.follows > 0 && sh.times[1] < window
				if l.gated && o.FollowUps {
					l.need = sh.follows
				}
				if l.gated && o.Pairs {
					l.after = l.dmg.clone()
				}
				if l.third {
					l.need = max(l.need, 2)
				}
			}
			var o Outcome
			switch {
			case f.destroyed:
				o = Kill
			case f.interior && x.broke:
				o = Shatter
			case f.interior:
				o = Pen
			case x.ricochet:
				o = Ricochet
			default:
				o = NonPen
			}
			view.vr.Counts[o]++
			v.r.Shots++
			if x.first >= 0 {
				p := view.first[x.first]
				if p == nil {
					p = &PlateInfo{Name: t.parts[x.first].Name}
					view.first[x.first] = p
				}
				p.Shots++
				p.Mm += x.firstCharge
			}
		}
	}
	return nil
}

// extras gives, for each view, the most follow-ups that each line can need, then the pairs:
// the first shot of line i, then a shot along another line j of the same direction that alone does not kill.
func (v *volley) extras() []request {
	var out []request
	for vi := range v.views {
		view, lines := &v.views[vi], v.lines[vi]
		for li, l := range view.lines {
			for k := 1; k <= l.need; k++ {
				out = append(out, request{&lines[li], uint64(k)<<32 | uint64(vi<<16|li)})
			}
		}
		for i, l := range view.lines {
			if l.after.hp == nil {
				continue
			}
			for j := range lines {
				if j != i && lines[j].dir == lines[i].dir && !view.lines[j].alone {
					out = append(out, request{&lines[j], 1<<63 | uint64(j)<<32 | uint64(vi<<16|i)})
				}
			}
		}
	}
	return out
}

// finish takes the shots of extras; fired gives the shot of request i. It
// does not ask for the follow-ups after a kill.
func (v *volley) finish(fired func(i int) (*shot, error)) (Result, error) {
	n := 0
	for vi, view := range Views {
		w, lines := &v.views[vi], v.lines[vi]
		vr, fl := &w.vr, &w.fl
		for _, l := range w.lines {
			kill := 0
			for k := 1; k <= l.need; k++ {
				v.r.Extra++
				x, err := fired(n + k - 1)
				if err != nil {
					return Result{}, err
				}
				if x.resolve(l.dmg).destroyed {
					kill = k
					break
				}
			}
			n += l.need
			if l.gated {
				fl.Lines++
				if v.o.FollowUps && kill > 0 && kill <= v.sh.follows {
					fl.Kills++
					fl.Shots += kill
					fl.Seconds += v.sh.times[kill-1]
				}
			}
			if l.silenced {
				fl.Silenced++
			}
			if l.third {
				fl.Third++
				if kill > 0 && kill <= 2 {
					fl.ThirdKills++
				}
			}
		}
		for i, l := range w.lines {
			if l.after.hp == nil {
				continue
			}
			for j := range lines {
				if j == i || lines[j].dir != lines[i].dir || w.lines[j].alone {
					continue
				}
				fl.Pairs++
				v.r.Extra++
				x, err := fired(n)
				if err != nil {
					return Result{}, err
				}
				if x.resolve(l.after.clone()).destroyed {
					fl.PairKills++
				}
				n++
			}
		}
		if *fl != (Follow{}) {
			fl.Seconds = math.Round(fl.Seconds*1000) / 1000
			vr.Follow = fl
		}
		for _, p := range w.first {
			p.Mm = math.Round(p.Mm / float64(p.Shots))
			vr.Plates = append(vr.Plates, *p)
		}
		sort.Slice(vr.Plates, func(i, j int) bool {
			a, b := vr.Plates[i], vr.Plates[j]
			return a.Shots > b.Shots || a.Shots == b.Shots && a.Name < b.Name
		})
		vr.Plates = vr.Plates[:min(3, len(vr.Plates))]
		if n := len(lines); n > 0 {
			vr.Score = (float64(vr.Counts[Kill]) + 0.4*float64(vr.Counts[Pen]+vr.Counts[Shatter])) / float64(n)
		}
		v.r.Views = append(v.r.Views, *vr)
		v.r.Score += view.Weight * vr.Score
	}
	return v.r, nil
}

// shoot fires the volley on the CPU, each shot when it is due.
func (v *volley) shoot() (Result, error) {
	var hits []geom.Hit
	var leaf []span
	var qs []request
	fire := func(i int) (*shot, error) {
		x := v.shot(qs[i])
		x.hits, x.leaf = hits, leaf
		x.run(*qs[i].line)
		hits, leaf = x.hits, x.leaf
		return x, nil
	}
	qs = v.firsts()
	if err := v.tally(fire); err != nil {
		return Result{}, err
	}
	qs = v.extras()
	return v.finish(fire)
}
