package sim

import (
	"math"
	"slices"

	"shotdb/dm"
)

const (
	flightStep = 0.005 // s
	flightMax  = 150.0 // s
	soundSpeed = 340.0 // m/s
	gravity    = 9.81
	// Fitted on recorded flights of Spike, Akeron MP and QN502CDD missiles, see README.md.
	liftSlope    = 10.5 // lift coefficient per radian of incidence, for a wingAreaMult of 1
	maxAttack    = 0.35 // rad, the largest incidence
	autopilotLag = 0.1  // s
)

// flight is the state of a rocket at the target, or at the time limit.
type flight struct {
	t, dist float64 // s and m from the launch
	speed   float64
	down    float64 // degrees below the horizontal
	hit     bool    // it came to the target
}

// impactElevations gives the angles below the horizontal at which a missile
// with a loft hits targets that the shooter sees at the given angles down.
func impactElevations(sh *dm.Shell, dist float64, elevations []float64) []float64 {
	out := slices.Clone(elevations)
	for i, e := range elevations {
		// Very near, a missile that starts upwards passes over the target. Its line then stays the line of sight.
		if f := fly(sh, dist, dist*math.Tan(e*math.Pi/180), flightMax); f.hit {
			out[i] = math.Round(f.down*10) / 10
		}
	}
	return out
}

// fly moves a rocket to a target at the distance dist and drop m lower, for at
// most limit s. Only a missile with a loft flies a curve: the others fly straight.
func fly(sh *dm.Shell, dist, drop, limit float64) flight {
	m, l := sh.Motor, sh.Loft
	area := math.Pi * sh.Caliber * sh.Caliber / 4
	v := m.Start
	x, y, path, attack, accel := 0.0, 0.0, 0.0, 0.0, 0.0
	loft := l != nil
	if loft {
		path = sh.LaunchUp * math.Pi / 180
	}
	t := 0.0
	for ; t < limit; t += flightStep {
		dx, dy := dist-x, -drop-y
		left := math.Hypot(dx, dy)
		if left <= v*flightStep*1.5 || dx <= 0 {
			return flight{t, x, v, -path * 180 / math.Pi, left <= max(1, v*flightStep*1.5)}
		}
		force, mass := burn(m, t, sh.Mass)
		q := 0.5 * airDensity * v * v
		if l != nil && v > 0 {
			los := math.Atan2(dy, dx)
			rate := v * math.Sin(los-path) / left
			want := l.Nav * rate * v
			if loft && (los < l.EndElevation*math.Pi/180 || math.Abs(rate) > l.EndRate*math.Pi/180) {
				loft = false
			}
			if loft {
				want = max(want, (l.Elevation-(path+attack)*180/math.Pi)*l.Accel)
			}
			if t < l.TimeOut {
				want = 0
			}
			want = max(-l.MaxAccel*gravity, min(l.MaxAccel*gravity, want))
			accel += (want - accel) * flightStep / autopilotLag
			lift := q*area*m.Wing*liftSlope + force // N per radian
			attack = (accel + gravity*math.Cos(path)) * mass / lift
			attack = max(-maxAttack, min(maxAttack, attack))
			path += (attack*lift/mass - gravity*math.Cos(path)) / v * flightStep
			v -= gravity * math.Sin(path) * flightStep
		}
		v = min(m.End, v+(force-q*area*m.Cx*dragFactor(v/soundSpeed))/mass*flightStep)
		x += v * math.Cos(path) * flightStep
		y += v * math.Sin(path) * flightStep
	}
	return flight{t: t, dist: x, speed: v, down: -path * 180 / math.Pi}
}

// dragFactor is the factor on CxK of the game at a Mach number.
func dragFactor(mach float64) float64 {
	switch {
	case mach < 0.61:
		return 0.308
	case mach < 1:
		return 0.505*math.Pow(mach-0.61, 2.31) + 0.308
	case mach < 1.4:
		return 0.4485*math.Pow(mach-1, 0.505)*math.Exp(-5.68*(mach-1)) + 0.551
	case mach < 4:
		return mach / ((0.356*mach+2.237)*mach - 1.4)
	}
	return 0.302
}

// burn is the thrust and the mass at a time after the launch.
func burn(m *dm.Motor, t, mass float64) (force, now float64) {
	t -= m.Delay
	if t < 0 {
		return 0, mass
	}
	for _, s := range m.Stages {
		if t < s.Time {
			return s.Force, mass + (s.Mass-mass)*t/s.Time
		}
		t -= s.Time
		mass = s.Mass
	}
	return 0, mass
}
