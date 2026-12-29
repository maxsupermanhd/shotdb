package sim

import (
	"math"

	"shotdb/dm"
)

// ShellDetail holds the values of a round that the simulation uses, at Options.Range. The page shows them.
type ShellDetail struct {
	Impact float64 `json:"impact"`           // m/s at the target
	Body   float64 `json:"body,omitempty"`   // flat penetration of the kinetic body, mm; none for a HEAT or HESH shell
	Tandem bool    `json:"tandem,omitempty"` // the body is a tandem precharge
	Jet    *Jet    `json:"jet,omitempty"`
	Burst  *Burst  `json:"burst,omitempty"`
	Rocket *Rocket `json:"rocket,omitempty"`
	Darts  *Split  `json:"darts,omitempty"`
	Fuse   *Fuse   `json:"fuse,omitempty"`
	Break  *Break  `json:"break,omitempty"`
	Next   float64 `json:"next,omitempty"` // s from the first shot to the next one; none for a guided round
}

// Jet is the shaped charge, or the squash head of HESH.
type Jet struct {
	Pen    float64 `json:"pen"`              // mm
	Air    float64 `json:"air"`              // mm lost per metre of air
	Length float64 `json:"length"`           // m
	Normal bool    `json:"normal,omitempty"` // HESH: the angle of the plate does not count
	EFP    bool    `json:"efp,omitempty"`    // an explosively formed projectile
	Down   float64 `json:"down,omitempty"`   // degrees from the flight direction down to the jet
}

// Burst is the explosion of the filler. Radii are in m: full damage up to the first, none from the second on.
type Burst struct {
	TNT      float64    `json:"tnt"` // kg, for the splash and the overpressure
	Pen      float64    `json:"pen"` // splash penetration, mm
	Radius   [2]float64 `json:"radius"`
	Closed   *Pressure  `json:"closed,omitempty"` // in a closed compartment that the burst reaches
	Open     *Pressure  `json:"open,omitempty"`   // in an open compartment
	FragPen  float64    `json:"fragPen,omitempty"`
	FragDist float64    `json:"fragDist,omitempty"` // m
}

// Pressure is the overpressure of a burst.
type Pressure struct {
	Pen    float64    `json:"pen"` // mm
	Radius [2]float64 `json:"radius"`
}

// Fuse is what sets off the filler.
type Fuse struct {
	Armour float64 `json:"armour"`          // mm that arms it
	Delay  float64 `json:"delay"`           // m from there to the burst
	Radius float64 `json:"radius"`          // of the proximity fuse, m; 0 if it has none for ground vehicles
	Arm    float64 `json:"arm,omitempty"`   // m from the launch before the proximity fuse works
	Above  float64 `json:"above,omitempty"` // m above the line of sight
}

// Rocket is the motion of a rocket, m/s.
type Rocket struct {
	Start float64 `json:"start"`
	Top   float64 `json:"top"`
}

// Split is the separation of a missile into darts.
type Split struct {
	Count  int     `json:"count"`
	After  float64 `json:"after"`            // s
	Side   float64 `json:"side"`             // m between two darts at the target
	Before bool    `json:"before,omitempty"` // the target is nearer than the separation: the whole missile hits
}

// Break is the armour that breaks the core of a round.
type Break struct {
	Min   float64 `json:"min"` // mm
	Max   float64 `json:"max"`
	Speed float64 `json:"speed"` // m/s: a slower core does not break
}

// detail gives the values of a round. g is the round as fired: with darts, sh is one of them.
func (sh *shell) detail(d *dm.Tables, g *dm.Shell) *ShellDetail {
	round := func(x, step float64) float64 { return math.Round(x*step) / step }
	out := &ShellDetail{Impact: math.Round(sh.speed), Tandem: sh.KineticType == "tandemPrecharge"}
	if sh.Cumulative <= 0 || sh.Rocket {
		out.Body = round(sh.body, 10)
	}
	if sh.Cumulative > 0 {
		out.Jet = &Jet{Pen: round(sh.Cumulative, 10), Air: sh.airLoss(d), Length: round(sh.CumDist, 10), Normal: sh.ByNormal, EFP: sh.JetType == "explosiveFormedProjectile", Down: sh.JetDown}
	}
	if m := g.Motor; m != nil {
		out.Rocket = &Rocket{Start: math.Round(m.Start), Top: math.Round(m.End)}
	}
	if x := g.Darts; x != nil {
		out.Darts = &Split{Count: x.Count, After: round(x.After, 100), Side: round(sh.spread*math.Sqrt(3), 100), Before: sh.count == 1}
	}
	if sh.BreakMax > 0 {
		out.Break = &Break{Min: round(sh.BreakMin, 10), Max: round(sh.BreakMax, 10), Speed: math.Round(sh.BreakSpeed)}
	}
	if len(sh.times) > 0 {
		out.Next = round(sh.times[0], 100)
	}
	if sh.ExplMass <= 0 {
		return out
	}
	out.Fuse = &Fuse{Armour: round(sh.ExplThresh, 100), Delay: round(sh.FuseDelay, 1000)}
	if f := sh.Fuse; f != nil {
		out.Fuse.Radius, out.Fuse.Arm, out.Fuse.Above = f.Radius, f.Arm, f.Above
	}
	tnt := sh.ExplMass * strength(d.Strength, sh.ExplType)
	radii := func(b dm.Blast) [2]float64 {
		return [2]float64{round(dm.Interp(b.Inner, tnt), 100), round(dm.Interp(b.Outer, tnt), 100)}
	}
	b := &Burst{TNT: round(tnt, 10000), Pen: round(dm.Interp(d.Splash.Pen, tnt), 10), Radius: radii(d.Splash)}
	if sh.Pressure {
		b.Closed = &Pressure{Pen: round(dm.Interp(d.Closed.Pen, tnt), 10), Radius: radii(d.Closed)}
		b.Open = &Pressure{Pen: round(dm.Interp(d.Opened.Pen, tnt), 10), Radius: radii(d.Opened)}
	}
	if class, t := shatters(d, sh.Shell); class != nil {
		pen, dist := 1.0, 1.0
		if sh.Shatter != nil {
			pen, dist = 0, 0
			for _, s := range sh.Shatter.Segments {
				pen, dist = max(pen, s.PenScale), max(dist, s.RadiusScale)
			}
		}
		b.FragPen, b.FragDist = round(pen*dm.Interp(class.Pen, t), 10), round(dist*dm.Interp(class.Radius, t), 10)
	}
	out.Burst = b
	return out
}
