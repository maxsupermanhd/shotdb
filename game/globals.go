package game

import (
	"errors"
	"math"
	"sort"
	"strings"

	"shotdb/dm"
)

func map4(m tree, key string) dm.Map4 {
	l, ok := m[key].([]any)
	if !ok || len(l) != 4 {
		return dm.Map4{}
	}
	var out dm.Map4
	for i, v := range l {
		out[i], _ = v.(float64)
	}
	return out
}

func (r *required) blast(m tree) dm.Blast {
	c := func(k string) []dm.Point { return r.points(m, k, "p") }
	return dm.Blast{Inner: c("explosiveMassToInnerRadius"), Outer: c("explosiveMassToOuterRadius"), Pen: c("explosiveMassToPenetration"), Damage: c("explosiveMassToDamage")}
}

func (d *Data) loadGlobals(dmb, expl tree) error {
	g := &d.Globals
	need := required{file: "config/damagemodel.blk"}
	g.PierceDispersion = need.num(dmb, "pierceDispersion")
	g.JetDispersion = need.num(dmb, "cumulativePierceDispersion")
	g.AirArmor = need.num(dmb, "cumulativeAirArmor")
	g.FragThin = need.num(dmb, "armorFragmentsThicknessThreshold")
	g.FragPierce = need.num(dmb, "armorFragmentsPierceThreshold")
	g.RicochetSpeedMul = need.num(dmb, "ricochetSpeedMul")
	g.EffectThreshold = need.num(dmb, "partDamageEffectThreshold")
	g.ExplOffset = need.num(dmb, "defaultExplosionOffset")
	g.SplashThreshold = need.num(dmb, "splashPenetrationToArmorThreshold")
	if g.Integrity = map4(dmb, "shellIntegrityAfterExplosionByExplosiveMass"); g.Integrity == (dm.Map4{}) {
		need.missing("shellIntegrityAfterExplosionByExplosiveMass")
	}
	g.EnergyToDamage = need.points(dmb, "kineticEnergyToDamage", "p")
	for _, p := range need.points(dmb, "ricochetPenetrationModifier", "mod") {
		g.RicochetPenKept = append(g.RicochetPenKept, dm.Point{X: math.Sin(p.X * math.Pi / 180), Y: p.Y})
	}
	if need.err != nil {
		return need.err
	}

	need = required{file: "gamedata/damage_model/explosive.blk"}
	g.Strength, g.Brisance = map[string]float64{}, map[string]float64{}
	for name, v := range need.block(expl, "explosiveTypes") {
		if t, ok := v.(tree); ok {
			g.Strength[name] = numOr(t, "strengthEquivalent", 1)
			g.Brisance[name] = numOr(t, "brisanceEquivalent", 1)
		}
	}
	g.Splash = need.blast(need.block(expl, "explosiveTypeToSplashParams"))
	g.Closed = need.blast(need.block(expl, "explosiveTypeToPressureParams"))
	g.Opened = need.blast(need.block(expl, "explosiveTypeToPressureOpenParams"))
	classes := need.block(expl, "explosiveTypeToShattersParams")
	for name, v := range classes {
		if c, ok := v.(tree); ok {
			g.Shatters = append(g.Shatters, dm.ShatterClass{
				Name: name, Fill: need.num(c, "fillingRatio"),
				Radius: need.points(c, "explosiveMassToRadius", "p"), Pen: need.points(c, "explosiveMassToPenetration", "p"),
				Dmg: need.points(c, "explosiveMassToDamage", "p"), Cnt: need.points(c, "bodyMassToShattersCount", "p"),
			})
		}
	}
	if len(g.Shatters) == 0 {
		need.missing("explosiveTypeToShattersParams")
	}
	if need.err != nil {
		return need.err
	}
	sort.Slice(g.Shatters, func(i, j int) bool { return g.Shatters[i].Fill < g.Shatters[j].Fill })

	presets, err := d.blk("aces", "gamedata/damage_model/secondary_shatter_presets.blk")
	if err != nil {
		return err
	}
	g.Spall = map[string]*dm.SpallPreset{}
	for name, v := range presets {
		if p, ok := v.(tree); ok {
			g.Spall[name] = spallPreset(p)
		}
	}
	if g.Spall["default"] == nil {
		return errors.New("gamedata/damage_model/secondary_shatter_presets.blk: no preset default")
	}
	return nil
}

func spallPreset(p tree) *dm.SpallPreset {
	s := &dm.SpallPreset{
		ByNormal: p["byNormal"] == true,
		Count:    map4(p, "residualArmorPenetrationToShatterCountMult"),
		Pen:      map4(p, "residualArmorPenetrationToShatterPenetrationMult"),
		Dmg:      map4(p, "residualArmorPenetrationToShatterDamageMult"),
		Cal:      map4(p, "caliberToArmorToShatterCountMult"),

		ArmorCount: map4(p, "armorMassToShatterCount"),
		ShellCount: map4(p, "shellMassToShatterCount"),
		ArmorPen:   map4(p, "residualPenetrationToArmorShatterPenetrationMult"),
		ArmorDmg:   map4(p, "residualPenetrationToArmorShatterDamageMult"),
		ShellPen:   map4(p, "residualPenetrationToShellShatterPenetrationMult"),
		ShellDmg:   map4(p, "residualPenetrationToShellShatterDamageMult"),
	}
	s.Mass = s.ArmorCount != (dm.Map4{}) || s.ShellCount != (dm.Map4{})
	if !s.Mass && s.Cal == (dm.Map4{}) {
		s.Cal = dm.Map4{0.5, 1, 0.5, 1}
	}
	for _, k := range sortedKeys(p) {
		sec, ok := p[k].(tree)
		if !ok || !strings.HasPrefix(k, "section") {
			continue
		}
		sh, _ := sec["shatter"].(tree)
		a, _ := sec["angles"].([]any)
		ang, _ := vec2(a)
		pair := func(key string) [2]float64 {
			l, _ := sh[key].([]any)
			v, _ := vec2(l)
			return [2]float64{v.X, v.Y}
		}
		count := numOr(sh, "count", 0)
		if s.Mass {
			count = numOr(sh, "countPortion", 0)
		}
		agg := true
		if b, ok := sh["aggregateDamage"].(bool); ok {
			agg = b
		}
		s.Sections = append(s.Sections, dm.SpallSection{
			Inner: ang.X, Outer: ang.Y, Distance: numOr(sh, "distance", 1), Count: count,
			Shell: sh["shellShatter"] == true, Pen: pair("penetration"), Dmg: pair("damage"),
			Aggregate: agg, FireMult: numOr(sh, "onHitChanceMultFire", 1),
		})
	}
	return s
}
