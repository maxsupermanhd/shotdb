// Command gpubench measures the CPU path and the GPU paths of the compute
// workers in a browser, on the same targets, and compares their results. Run
// ./build.sh first.
//
//	gpubench -data DIR [-shooter ID] [-step N] [-lines N] [-runs cpu:1,cpu:8,webgl:1,webgpu:4] [-browser PATH] [-moved SHARE] [-score DIFF]
//
// It starts a headless Firefox with a temporary profile, which has
// WebGPU on when a run needs it.
// With -browser "" it waits for a browser that the user opens on the printed
// address. Each run is a path and a count of workers. A GPU run that comes
// after a CPU run fails when its results differ by more than -moved or -score.
package main

import (
	"cmp"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"shotdb/game"
	"shotdb/packet"
	"shotdb/sim"
)

//go:embed bench.html
var page []byte

const webgpuPref = `user_pref("dom.webgpu.enabled", true);
`

const prefs = `user_pref("privacy.reduceTimerPrecision", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("browser.shell.checkDefaultBrowser", false);
`

type run struct {
	Gpu     string `json:"gpu"` // webgl, webgpu, or empty for the CPU
	Workers int    `json:"workers"`
}

// limits are the largest differences between the CPU and a GPU path that pass.
type limits struct {
	moved float64 // share of the first shots with another outcome
	score float64 // mean difference of a round score
}

type report struct {
	Ms      float64           `json:"ms"`
	Results map[string]string `json:"results"`
	Error   string            `json:"error"`
}

func main() {
	dir := flag.String("data", ".", "War Thunder install")
	shooters := flag.String("shooter", "us_m4a2_sherman,germ_leopard_2a6", "shooters")
	step := flag.Int("step", 20, "fire at every N-th unit")
	lines := flag.Int("lines", sim.Samples[sim.DefaultSample].Lines(), "shot lines a round")
	runs := flag.String("runs", "cpu:1,webgl:1,cpu:8,webgl:8,cpu:16,webgl:16", "path:workers, ...")
	browser := flag.String("browser", "firefox", "Firefox to start; empty to open the page by hand")
	var limit limits
	flag.Float64Var(&limit.moved, "moved", 5e-4, "fail when a larger share of the first shots has another outcome on the GPU")
	flag.Float64Var(&limit.score, "score", 5e-4, "fail when the round scores differ by more on average")
	flag.Parse()
	if err := bench(*dir, strings.Split(*shooters, ","), *step, *lines, *runs, *browser, limit); err != nil {
		log.Fatal(err)
	}
}

func bench(dir string, shooters []string, step, lines int, list, browser string, limit limits) (err error) {
	sample := slices.IndexFunc(sim.Samples, func(s sim.Sample) bool { return s.Lines() == lines })
	if sample < 0 || step < 1 {
		return errors.New("bad -lines or -step")
	}
	var runs []run
	for _, s := range strings.Split(list, ",") {
		path, n, _ := strings.Cut(s, ":")
		workers, err := strconv.Atoi(n)
		if err != nil || !slices.Contains([]string{"cpu", "webgl", "webgpu"}, path) || workers < 1 {
			return fmt.Errorf("bad run %q", s)
		}
		if path == "cpu" {
			path = ""
		}
		runs = append(runs, run{path, workers})
	}
	data, err := game.Open(game.Dir(dir))
	if err != nil {
		return err
	}
	files := map[string][]byte{"/": page}
	if files["/tables"], err = packet.Tables(&data.Tables); err != nil {
		return err
	}
	for _, id := range shooters {
		a, err := data.Vehicle(id)
		if err != nil {
			return err
		}
		if files["/shooter/"+id], err = packet.Shooter(a); err != nil {
			return err
		}
	}
	var units, targets []string
	for id := range data.Units {
		units = append(units, id)
	}
	slices.Sort(units)
	for i := 0; i < len(units); i += step {
		id := units[i]
		v, err := data.Vehicle(id)
		if err != nil {
			return err
		}
		if files["/target/"+id], err = packet.Target(v); err != nil {
			return err
		}
		path, off, n, err := data.Collision(v)
		if err != nil {
			return err
		}
		if files["/collision/"+id], err = game.Dir(dir).ReadAt(path, off, n); err != nil {
			return err
		}
		targets = append(targets, id)
	}
	if files["/plan"], err = json.Marshal(map[string]any{"shooters": shooters, "targets": targets, "runs": runs, "sample": sample}); err != nil {
		return err
	}

	reports := make(chan report)
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		b, ok := files[r.URL.Path]
		if !ok {
			http.FileServer(http.Dir("dist")).ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
		}
		if _, err := w.Write(b); err != nil {
			log.Print(err)
		}
	})
	http.HandleFunc("/report", func(w http.ResponseWriter, r *http.Request) {
		var x report
		if err := json.NewDecoder(r.Body).Decode(&x); err != nil {
			x.Error = err.Error()
		}
		reports <- x
	})
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	failed := make(chan error, 2)
	go func() { failed <- http.Serve(l, nil) }()
	url := "http://" + l.Addr().String() + "/"
	log.Printf("%d targets, %s", len(targets), url)
	if browser != "" {
		var profile string
		if profile, err = os.MkdirTemp("", "gpubench"); err != nil {
			return err
		}
		defer func() { err = errors.Join(err, os.RemoveAll(profile)) }()
		text := prefs
		if strings.Contains(list, "webgpu") {
			text += webgpuPref
		}
		if err := os.WriteFile(filepath.Join(profile, "user.js"), []byte(text), 0o644); err != nil {
			return err
		}
		c := exec.Command(browser, "--headless", "--no-remote", "--new-instance", "--profile", profile, url)
		if err := c.Start(); err != nil {
			return err
		}
		exited := make(chan struct{})
		go func() {
			failed <- fmt.Errorf("the browser stopped: %v", c.Wait())
			close(exited)
		}()
		defer func() {
			if err := c.Process.Signal(os.Interrupt); err != nil {
				log.Print(err)
			}
			<-exited
		}()
	}

	for _, id := range shooters {
		var cpu map[string]string
		base := 0.0
		fmt.Printf("%s\npath    workers  wall ms  ms a target  targets/s  against cpu:1\n", id)
		for _, r := range runs {
			var x report
			select {
			case x = <-reports:
			case err := <-failed:
				return err
			case <-time.After(10 * time.Minute):
				return errors.New("no report in 10 minutes")
			}
			if x.Error != "" {
				return errors.New(x.Error)
			}
			for t, text := range x.Results {
				var e struct{ Error string }
				if err := json.Unmarshal([]byte(text), &e); err != nil {
					return fmt.Errorf("%s: %w", t, err)
				}
				if e.Error != "" {
					return fmt.Errorf("%s: %s", t, e.Error)
				}
			}
			path := cmp.Or(r.Gpu, "cpu")
			per := x.Ms / float64(len(targets))
			if r.Gpu == "" && r.Workers == 1 {
				base = per
			}
			gain := "-"
			if base > 0 {
				gain = fmt.Sprintf("%.2fx", base/per)
			}
			fmt.Printf("%-6s  %7d  %7.0f  %11.1f  %9.1f  %s\n", path, r.Workers, x.Ms, per, 1000/per, gain)
			if r.Gpu == "" {
				cpu = x.Results
			} else if cpu != nil {
				if err := compare(cpu, x.Results, limit); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// compare prints how far the results of the GPU path are from those of the CPU path, and fails above the limits.
func compare(cpu, gpu map[string]string, limit limits) error {
	order := []sim.Outcome{sim.Kill, sim.Pen, sim.Shatter, sim.Ricochet, sim.NonPen}
	var shots, moved, rounds, equal, best, targets, cpuKills, gpuKills int
	var pairs, cpuPairs, gpuPairs, cpuFollow, gpuFollow int
	sum, most := 0.0, 0.0
	for id, text := range cpu {
		var a, b struct {
			sim.Result
			Error string
		}
		if err := json.Unmarshal([]byte(text), &a); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(gpu[id]), &b); err != nil {
			return fmt.Errorf("%s: %w", id, err)
		}
		if a.Error != "" || b.Error != "" {
			return fmt.Errorf("%s: cpu %q, gpu %q", id, a.Error, b.Error)
		}
		targets++
		if a.Shell != nil && a.Shell.Index != b.Shell.Index {
			best++
		}
		for k := range a.Each {
			d := math.Abs(a.Each[k].Score - b.Each[k].Score)
			sum, most = sum+d, max(most, d)
			rounds++
			if d == 0 {
				equal++
			}
			for i, x := range a.Each[k].Views {
				y := b.Each[k].Views[i]
				for _, o := range order {
					shots += x.Counts[o]
					moved += max(0, x.Counts[o]-y.Counts[o])
				}
				cpuKills += x.Counts[sim.Kill]
				gpuKills += y.Counts[sim.Kill]
				if x.Follow != nil {
					pairs, cpuPairs, cpuFollow = pairs+x.Follow.Pairs, cpuPairs+x.Follow.PairKills, cpuFollow+x.Follow.Kills
				}
				if y.Follow != nil {
					gpuPairs, gpuFollow = gpuPairs+y.Follow.PairKills, gpuFollow+y.Follow.Kills
				}
			}
		}
	}
	mean := sum / float64(max(rounds, 1))
	fmt.Printf("      outcome counts: %d of %d first shots moved, kills %d cpu %d gpu\n", moved, shots, cpuKills, gpuKills)
	fmt.Printf("      follow-up kills %d cpu %d gpu, pair kills %d cpu %d gpu of %d\n", cpuFollow, gpuFollow, cpuPairs, gpuPairs, pairs)
	fmt.Printf("      round scores: %d of %d equal, mean difference %.5f, largest %.4f; best round differs on %d of %d targets\n",
		equal, rounds, mean, most, best, targets)
	if share := float64(moved) / float64(max(shots, 1)); share > limit.moved || mean > limit.score {
		return fmt.Errorf("the GPU results differ too much: %.2g of the first shots moved (limit %.2g), mean score difference %.2g (limit %.2g)", share, limit.moved, mean, limit.score)
	}
	return nil
}
