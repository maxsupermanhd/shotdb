//go:build js && wasm

// Command compute runs the shot simulation in a compute worker, as
// globalThis.compute. It reads no game files: the manager sends it the
// packets of package packet, and the page gives it the bytes of each
// target's collision resource.
//
//	compute.tables(bytes)                 -> error message, "" if none
//	compute.shooter(bytes, round, sample, options)
//	                                      -> error message, "" if none; round -1 for the best,
//	                                         sample an index in sim.Samples, options the JSON of sim.Options
//	compute.simulate(bytes, collision)    -> JSON of a sim.Result, or {target, error}
//	compute.simulateGpu(bytes, collision, gpu)
//	                                      -> Promise of the same; gpu is a Gl of web/src/gl.ts or a GpuClient of web/src/gpuclient.ts
//
// The calls take the byte arrays that they get. Each other call is synchronous. A panic comes back as an error.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"runtime/debug"
	"syscall/js"
	"time"

	"shotdb/dm"
	"shotdb/packet"
	"shotdb/sim"
)

var (
	tables  *dm.Tables
	shooter *dm.Vehicle
	round   = -1
	sample  = sim.Samples[sim.DefaultSample]
	options = sim.DefaultOptions
)

func main() {
	debug.SetGCPercent(50) // wasm memory never shrinks, so garbage costs more here than the time to collect it
	api := js.Global().Get("Object").New()
	api.Set("tables", js.FuncOf(func(_ js.Value, args []js.Value) any {
		err := guard(func() (err error) {
			tables, err = packet.ReadTables(bytesOf(args[0]))
			return err
		})
		if err != nil {
			return err.Error()
		}
		return ""
	}))
	api.Set("shooter", js.FuncOf(func(_ js.Value, args []js.Value) any {
		err := guard(func() (err error) {
			round = args[1].Int()
			i := args[2].Int()
			if i < 0 || i >= len(sim.Samples) {
				return fmt.Errorf("no sample %d", i)
			}
			sample = sim.Samples[i]
			if options, err = sim.ParseOptions([]byte(args[3].String())); err != nil {
				return err
			}
			shooter, err = packet.ReadShooter(bytesOf(args[0]))
			return err
		})
		if err != nil {
			return err.Error()
		}
		return ""
	}))
	api.Set("simulate", js.FuncOf(func(_ js.Value, args []js.Value) any {
		return job{tables, shooter, round, sample, options}.simulate(args[0], args[1], nil)
	}))
	api.Set("simulateGpu", js.FuncOf(func(_ js.Value, args []js.Value) any {
		j := job{tables, shooter, round, sample, options} // the globals can change while the target waits for the GPU
		executor := js.FuncOf(func(_ js.Value, settle []js.Value) any {
			go func() {
				var tr *gpuTracer
				defer func() {
					if tr != nil {
						tr.scene.Call("free")
					}
				}()
				settle[0].Invoke(j.simulate(args[0], args[1], func(s *sim.Scene) (sim.Tracer, error) {
					nodes, tris, parts := jsBytes(s.Nodes), jsBytes(s.Tris), jsBytes(s.Parts)
					scene, err := try(func() js.Value { return args[2].Call("scene", nodes, tris, parts) })
					release(nodes, tris, parts)
					if err != nil {
						return nil, err
					}
					tr = &gpuTracer{scene}
					return tr, nil
				}))
			}()
			return nil
		})
		defer executor.Release()
		return js.Global().Get("Promise").New(executor)
	}))
	js.Global().Set("compute", api)
	select {}
}

type job struct {
	tables  *dm.Tables
	shooter *dm.Vehicle
	round   int
	sample  sim.Sample
	options sim.Options
}

func (j job) simulate(pkt, collision js.Value, open func(*sim.Scene) (sim.Tracer, error)) string {
	var out []byte
	var target string
	err := guard(func() error {
		start := time.Now()
		v, nodes, err := packet.ReadTarget(bytesOf(pkt), bytesOf(collision))
		if err != nil {
			return err
		}
		target = v.ID
		if j.tables == nil || j.shooter == nil {
			return errors.New("no tables or shooter yet")
		}
		r, err := sim.SimulateWith(open, j.tables, j.shooter, v, nodes, j.round, j.sample, j.options)
		if err != nil {
			return err
		}
		r.Ms = math.Round(float64(time.Since(start).Microseconds())/100) / 10
		out, err = json.Marshal(r)
		return err
	})
	if err != nil {
		out, _ = json.Marshal(map[string]string{"target": target, "error": err.Error()}) // a map of strings always encodes
	}
	return string(out)
}

func guard(work func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panic: %v", r)
		}
	}()
	return work()
}

// bytesOf takes the bytes of v and releases it.
func bytesOf(v js.Value) []byte {
	b := make([]byte, v.Get("length").Int())
	js.CopyBytesToGo(b, v)
	release(v)
	return b
}
