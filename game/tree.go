package game

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"shotdb/dm"
)

// A tree is one decoded BLK file: the .blkx JSON shape, which the binary decoder also gives.
type tree = map[string]any

func num(m tree, key string) (float64, bool) {
	v, ok := m[key].(float64)
	return v, ok
}

func numOr(m tree, key string, def float64) float64 {
	if v, ok := num(m, key); ok {
		return v
	}
	return def
}

// required reads the keys that a file must have. err names the first one that is missing.
type required struct {
	file string
	err  error
}

func (r *required) missing(key string) {
	if r.err == nil {
		r.err = fmt.Errorf("%s: no usable key %s: the game files changed, or a file is damaged", r.file, key)
	}
}

func (r *required) num(m tree, key string) float64 {
	v, ok := num(m, key)
	if !ok {
		r.missing(key)
	}
	return v
}

func (r *required) block(m tree, key string) tree {
	b, ok := m[key].(tree)
	if !ok {
		r.missing(key)
	}
	return b
}

func (r *required) vec2(m tree, key string) dm.Point {
	l, _ := m[key].([]any)
	p, ok := vec2(l)
	if !ok {
		r.missing(key)
	}
	return p
}

// points reads the points of the block key whose names start with prefix.
func (r *required) points(m tree, key, prefix string) []dm.Point {
	b, _ := m[key].(tree)
	out := points(b, prefix)
	if len(out) == 0 {
		r.missing(key)
	}
	return out
}

func str(m tree, key string) string {
	s, _ := m[key].(string)
	return s
}

// blocks gives the child blocks of a name, whether it holds one block or a list of them.
func blocks(m tree, key string) []tree {
	switch v := m[key].(type) {
	case tree:
		return []tree{v}
	case []any:
		var out []tree
		for _, e := range v {
			if b, ok := e.(tree); ok {
				out = append(out, b)
			}
		}
		return out
	}
	return nil
}

// points collects the 2D vector params of a block whose names start with prefix,
// sorted by x, then by y. A repeated name gives a list of vectors; every one counts.
func points(m tree, prefix string) []dm.Point {
	var out []dm.Point
	for k, v := range m {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		l, ok := v.([]any)
		if !ok {
			continue
		}
		if p, ok := vec2(l); ok {
			out = append(out, p)
			continue
		}
		for _, e := range l {
			if el, ok := e.([]any); ok {
				if p, ok := vec2(el); ok {
					out = append(out, p)
				}
			}
		}
	}
	// The game files have points with an equal x, and the map order of m is random.
	slices.SortFunc(out, func(a, b dm.Point) int { return cmp.Or(cmp.Compare(a.X, b.X), cmp.Compare(a.Y, b.Y)) })
	return out
}

func vec2(l []any) (dm.Point, bool) {
	if len(l) != 2 {
		return dm.Point{}, false
	}
	x, ok1 := l[0].(float64)
	y, ok2 := l[1].(float64)
	return dm.Point{X: x, Y: y}, ok1 && ok2
}

// strs gives a string param, or a list of them.
func strs(m tree, key string) []string {
	switch v := m[key].(type) {
	case string:
		return []string{v}
	case []any:
		var out []string
		for _, e := range v {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func sortedKeys(m tree) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}
