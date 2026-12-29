# Measurements

Measured times, sizes and result differences. README.md tells what the parts do. A row holds for the game
version and the machine that its section names.

## Follow-up shots

Native times with the follow-ups, the pairs and the third shot, 8 goroutines, 2.61.0.42 install, the queue of
1254 targets. The SPAA rows (M42, ZSU-23-4, M163) ran on 4 cores at low priority. "JSON" is the size of all results
of the queue, as the store keeps them:

| shooter | lines | wall time | JSON |
| --- | --- | --- | --- |
| M4A2 | 40 | 41.5 s | 5.55 MB |
| M4A2 | 160 | 95.5 s | 6.15 MB |
| M4A2 | 768 | 446.5 s | 6.76 MB |
| M42 | 40 | 23.4 s | 3.29 MB |
| M42 | 160 | 65.6 s | 3.55 MB |
| M42 | 768 | 171.3 s | 3.86 MB |
| ZSU-23-4 | 160 | 119.5 s | 4.28 MB |
| M163 | 160 | 76.3 s | 4.22 MB |

The pairs cost the most at many lines: a direction with n lines gives up to n(n-1) pairs. The
85 follow-ups of the ZSU-23-4 stop at the kill, so the cost does not grow as much as the
follow-ups.

## Speed

The times of this section are from an older CPU ray tracer. The present one takes about 0.6 of the time a target
in a compute worker (see [GPU path](#gpu-path) for present values).

Measured on the 2.61.0.37 install:

- Native, every one of the 1263 ground units as target, no target failed: with the M4A2
  (four rounds) 132 ms a pair on average, 174 ms at the 90th percentile, 279 ms at most;
  with the Leopard 2A6 (four rounds) 225 ms, 308 ms and 636 ms.
- In the page (wasm in a worker, headless Chromium), including reading and parsing each
  target's collision resource: the whole M4A2 queue of 1239 targets took 469 ms a pair on
  average. Modern pairs are the slowest: Leopard 2A6 on modern targets about 1.0 s, M1A2 on
  T-90A 1.1 s; WWII pairs 0.43 to 0.56 s. Wasm runs about 3.4 times slower than native.

In the page with the manager and the compute workers, on the 2.61.0.42 install (headless
Chromium, a Ryzen 7 3700X with 8 cores and 16 threads, the queue of 1254 targets). The time
of a pair counts the decode of the packet and the parse of the collision resource in the
compute worker, and not the load of the target in the manager. "Idle" is the share of the
time that a compute worker waits for a target.

| shooter | compute workers | wall time | ms a pair | idle | manager busy |
| --- | --- | --- | --- | --- | --- |
| M4A2 | 4 | 157 s | 498 ms | 0 % | 9 % |
| M4A2 | 8 | 83 s | 523 ms | 0 % | 22 % |
| M4A2 | 16 | 70 s | 872 ms | 0 % | 46 % |
| BT-5 | 4 | 118 s | 372 ms | 0 % | 12 % |
| BT-5 | 8 | 63 s | 398 ms | 0 % | 27 % |
| BT-5 | 16 | 52 s | 653 ms | 0 % | 59 % |

For each **Shots** step, the M4A2 queue with 8 compute workers (on the same machine and install):

| shots | shots in the queue | wall time | ms a pair |
| --- | --- | --- | --- |
| 40 | 200 640 | 41 s | 255 ms |
| 160 | 802 560 | 83 s | 523 ms |
| 768 | 3 852 288 | 279 s | 1764 ms |

The manager prepares a target in 11 ms with 4 compute workers and in 25 ms with 16, as the
threads are busier: it loads the unit, finds the collision resource and encodes the packet.
At 16 workers, each pair takes 1.7 times as long as at 8. The machine has 8 cores, so two
workers share each core, and 16 workers give only 1.2 times the speed of 8.

## GPU path

Measured in headless Firefox 162 with default settings, on a Ryzen 7 3700X (8 cores, 16 threads)
and an RTX 4060 Ti, 160 lines, 128 targets, ms of wall time a target:

| shooter | CPU, 8 workers | CPU, 16 | WebGL2, 8 workers | WebGL2, 16 |
| --- | --- | --- | --- | --- |
| M4A2 | 74 | 58 | 20 | 16 |
| Leopard 2A6 | 98 | 78 | 22 | 17 |

The times count the upload, the readback and the parse of the collision resource. They do not
count the manager. The shader uses single precision, so the results are not always the same. In
these runs 1 of 163 840 first shots had another outcome, and 1 of 1024 round scores differed, by
0.0025.

## Memory

Measured in headless Firefox 162
on the 2.63.0.47 install, as the most memory of the tab's process:

| queue | ray tracer | compute workers | memory |
| --- | --- | --- | --- |
| Leopard 2A6, 160 lines | CPU | 8 | 680 MB |
| Leopard 2A6, 160 lines | WebGL2 | 8 | 862 MB |
| Leopard 2A6, 768 lines | WebGL2 | 2 | 577 MB |
| Leopard 2A6, 768 lines | WebGL2 | 8 | 1050 MB |
| Leopard 2A6, 768 lines | WebGL2 | 16 | 1620 MB |
| ZSU-23-4, 768 lines | WebGL2 | 4 | 735 MB |
| ZSU-23-4, 768 lines | WebGL2 | 8 | 1043 MB |
| ZSU-23-4, 768 lines | WebGL2 | 16 | 1563 MB |

The rows with 768 lines are the first 150 to 200 targets. The page and the manager take about 430 MB of this, with
117 MB of wasm memory in the manager. Each compute worker adds about 35 MB on the CPU and about 75 MB with WebGL2 at
768 lines.
WebGL2 also keeps textures in the main process of Firefox: 250 MB with 8 workers at 768 lines.
