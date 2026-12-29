//go:build js && wasm

package main

import (
	"errors"
	"fmt"
	"slices"
	"syscall/js"
	"unsafe"

	"shotdb/sim"
)

// gpuTracer is a sim.Tracer over a scene of web/src/gl.ts or web/src/gpuclient.ts.
type gpuTracer struct{ scene js.Value }

func (g *gpuTracer) Trace(groups []sim.RayGroup, rays []sim.Ray, results []sim.RayResult, hits []sim.RayHit) ([]sim.RayResult, []sim.RayHit, error) {
	jsGroups, jsRays := jsBytes(groups), jsBytes(rays)
	p, err := try(func() js.Value { return g.scene.Call("trace", jsGroups, jsRays, len(rays)) })
	release(jsGroups, jsRays)
	if err != nil {
		return nil, nil, err
	}
	v, err := await(p)
	if err != nil {
		return nil, nil, fmt.Errorf("gpu: %w", err)
	}
	head := make([]uint32, 4)
	js.CopyBytesToGo(raw(head), v)
	used := int(min(head[1], head[2]))
	results, hits = slices.Grow(results[:0], len(rays))[:len(rays)], slices.Grow(hits[:0], used)[:used]
	at := len(raw(head))
	js.CopyBytesToGo(raw(results), v.Call("subarray", at))
	js.CopyBytesToGo(raw(hits), v.Call("subarray", at+len(raw(results))))
	release(v)
	return results, hits, nil
}

func raw[T any](s []T) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*int(unsafe.Sizeof(s[0])))
}

func jsBytes[T any](s []T) js.Value {
	b := raw(s)
	v := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(v, b)
	return v
}

// release frees the buffers of JS arrays that nothing uses any more. Without it, each
// one stays until the garbage collectors of Go and then of the browser run.
func release(arrays ...js.Value) {
	for _, v := range arrays {
		b := v.Get("buffer")
		// a buffer that went to another worker has no bytes left
		if b.Get("byteLength").Int() > 0 && b.Get("transfer").Type() == js.TypeFunction {
			b.Call("transfer", 0)
		}
	}
}

// try gives the exception of a JS call as an error.
func try(call func() js.Value) (v js.Value, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("gpu: %v", r)
		}
	}()
	return call(), nil
}

func await(p js.Value) (js.Value, error) {
	done := make(chan js.Value, 1)
	failed := make(chan error, 1)
	then := js.FuncOf(func(_ js.Value, args []js.Value) any {
		done <- args[0]
		return nil
	})
	defer then.Release()
	catch := js.FuncOf(func(_ js.Value, args []js.Value) any {
		failed <- errors.New(args[0].Call("toString").String())
		return nil
	})
	defer catch.Release()
	p.Call("then", then, catch)
	select {
	case v := <-done:
		return v, nil
	case err := <-failed:
		return js.Value{}, err
	}
}
