# nightflow

[![CI](https://github.com/KatoHearto/nightflow/actions/workflows/ci.yml/badge.svg)](https://github.com/KatoHearto/nightflow/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)

**Find the water a city is losing — and know when you cannot.**

Three hundred and forty-six million cubic metres a day, about thirty per cent of
everything pumped into distribution networks, never reaches anyone. It was
abstracted, treated, chlorinated and pressurised, and then it ran into the
ground. At a conservative 0.31 USD per cubic metre that is **39 billion dollars a
year** (Liemberger & Wyatt, IWA *Water Supply*, 2019).

The leak is two metres down. You do not find it by looking. You find it by
arithmetic, from a meter at the district inlet and a handful of pressure
sensors. This is that arithmetic: a hydraulic solver, a leak model, night-flow
analysis, sensor placement, calibration, and localisation — with a measured
account of how often the localisation is right.

→ **[Open it](https://katohearto.github.io/nightflow/)** — click any junction to
put a leak there. Or `nightflow locate model.inp` on an EPANET file.

---

## The uncomfortable number

Everything else in this readme is easier to believe than this table, so it goes
first. A leak is planted at a **known** junction of a synthetic town, the
network is simulated, and the method is asked to find what was put there. Eighty
candidates, five sensors, one centimetre of sensor noise:

| leak | exact node first | within one pipe | truth in the top 5 | median miss |
|---|---|---|---|---|
| 2 l/s | **8 %** | 25 % | 28 % | 339 m |
| 5 l/s | **23 %** | 44 % | 49 % | 170 m |
| 10 l/s | **36 %** | 63 % | 83 % | 120 m |
| 20 l/s | **45 %** | 73 % | 94 % | 120 m |

That is what leak localisation from pressure actually does. It is not a failure
— narrowing a 17-kilometre district to a couple of hundred metres is worth a
great deal to a crew with a listening stick — but it is not "the leak is at pipe
J7-5", and a tool that says that is lying.

So every output here is an **itinerary**, and the verdict has four values:

- **localised** — stable, clear of the noise, and wins by a margin
- **tied** — stable, but the runner-up is within the noise: treat the first few as one place
- **narrowed** — a real search area, smaller than the district
- **not localised** — the ranking is sorted noise; more sensors would help, reading the top row would not

## What the honest version cost me

I built the demand stress test first: perturb the demands by their uncertainty,
re-rank, and see whether the top candidate moves. It ran on a planted leak and
reported **100 % stability over four hundred draws**.

The answer was the wrong node.

Both statements were true. *A biased estimate does not move.* The stress test
measures whether an answer is **stable**, and a ranking that is consistently one
node off is perfectly stable. It is the most dangerous possible failure: a
confident wrong answer with a certificate attached.

The fix was not a better stress test. It was three things, all of which the
program now does:

1. a **plausible set** — every candidate whose misfit is within the sensor noise
   of the leader, which is usually dozens and is drawn on the map as a region
2. a **margin** — a winner that beats the runner-up by less than 5 % of the
   residual has not won
3. the **benchmark above**, which measures accuracy against a truth that was put
   there, rather than measuring stability and hoping

The stability figure is still reported. It now travels with the sentence
*"this says the answer does not move; it does not say the answer is right."*

## The forward direction, which is exact

The inverse problem is hard. The forward one is not, and it is checked against
things that do not depend on this code being right:

- **Mass balances at every node** to 2·10⁻¹⁵ m³/s. Not approximately.
- **Energy sums to zero around every independent loop.** On the Two-Loop
  benchmark the closure error is exactly 0.
- **Closed-form cases.** One pipe, two in series, two in parallel: the textbook
  answers, to nine decimal places, including that the headloss goes as the
  1.852 power of flow and not any other.
- **A published benchmark.** Alperovits & Shamir's Two-Loop network has a
  published least-cost set of diameters chosen to hold 30 m of head at every
  node. This solver reproduces that: every node passes, and the tightest sits at
  **0.445 m of slack** — exactly what a cost optimum should look like, because
  the constraint has to bind.
- **Three independent linear solvers.** Sparse LDLᵀ, dense Gaussian elimination
  and conjugate gradients agree to 10⁻¹⁰.

The solver is Todini and Pilati's global gradient algorithm. Its sign
conventions were **derived here rather than transcribed**, and the derivation is
in the file, because the one case that can be checked by hand — a reservoir at
100 m feeding one junction — is what catches a sign error that otherwise
converges quietly to the wrong answer.

## What is in it

```
src/core/       sparse LDL^T with a minimum-degree ordering (cuts fill by 65 %
                on a 780-node grid), units, and the conversions that make an
                EPANET file's flow unit decide every other unit in it
src/hydraulics/ Hazen-Williams, Darcy-Weisbach and Chezy-Manning; the network
                model; the GGA solver with check valves, pumps, PRV/PSV/FCV/TCV;
                extended-period simulation with tanks, patterns and controls
src/io/         EPANET INP in and out, with a LEDGER of everything it could not
                read, by line number
src/leak/       orifice, FAVAD, and the power law utilities actually use, with
                N1 between 0.5 and 1.5 depending on how elastic the crack is
src/analysis/   night flow and the IWA water balance; the sensitivity matrix;
                localisation; the uncertainty tests; sensor placement;
                roughness calibration with an identifiability check; the
                benchmark; and every method's limits in one file
src/networks/   the Two-Loop benchmark with its published optimum, and a
                reproducible synthetic town
```

### The trick that makes localisation affordable

At the converged solution the Newton system is `A H = F`. An extra outflow `dq`
at node `c` changes the right-hand side by `−dq` in row `c`, so `dH = −A⁻¹ e_c
dq`: **the sensitivity of every sensor to a leak at every candidate is the
inverse of the converged matrix.** And `A` is symmetric, so one solve with a
*sensor's* unit vector gives that sensor's entire row.

Five sensors and two thousand candidates therefore cost five triangular solves,
not two thousand hydraulic simulations — and the result is the exact
linearisation rather than a finite difference with a step size someone chose.
Measured against re-simulation, the median error is **0.52 %** for a 5 l/s leak.

The same matrix propagates demand uncertainty, because an extra demand and an
extra leak are the same thing to a mass balance. A thousand Monte Carlo draws
are a thousand matrix-vector products.

### Sensor placement, and where the money stops working

| sensors | exact node, 5 l/s leak |
|---|---|
| 3 | 13 % |
| 5 | 15 % |
| 8 | 33 % |
| 12 | 40 % |
| 20 | 38 % |

There is a knee. Greedy placement finds it at **6** for this town and says so.
Buying past it is buying nothing, and that is a more useful output than another
percentage point of algorithm.

With five sensors, **306 pairs of candidates** have signatures more than 99.9 %
aligned. No amount of averaging separates those; it is a property of the layout,
not of the data.

## Using it

```sh
node --test                            # 48 tests

nightflow solve      model.inp         # pressures, mass and energy checks
nightflow solve      --twoloop         # the published benchmark
nightflow simulate   model.inp --hours 24 --leak J7-5:5
nightflow nightflow  model.inp --properties 4200
nightflow locate     model.inp --sensors A,B,C --measured 41.2,38.7,44.0
nightflow place      model.inp --count 10
nightflow calibrate  model.inp --observe A=41.2,B=38.7
nightflow bench      --town --sweep    # the table at the top of this readme
nightflow detect     flows.csv
nightflow explain                      # every method's limits, in one place
```

`locate` exits 1 when the answer did **not** survive the uncertainty test.
`detect` exits 1 when a step was found. Nothing here touches the network: a
distribution model is critical infrastructure and does not leave the machine.

## What it will not do

- **Name a pipe with confidence it has not earned.** See the table at the top.
- **Apply rule-based controls** from an INP file. They are reported as ignored,
  with the line number, rather than silently dropped — a confident result from a
  partially read model looks exactly like a right one.
- **Calibrate more roughness groups than the data can see.** With 144 pipes and
  five sensors, individual values are unidentifiable; any optimiser will still
  report a beautiful fit. The identifiability check reports how many independent
  directions the observations actually contain.
- **Detect a leak that grew slowly.** A seasonal baseline absorbs it. That is
  what the night-flow trend is for, and the two are always reported together.
- **Claim an optimal sensor layout.** Choosing k of n is intractable; greedy is
  greedy and says so.
- **Turn a valve.** It computes; it does not operate.

## Sources

| | |
|---|---|
| Liemberger & Wyatt, IWA *Water Supply* 19(3) (2019) | 346 Mm³/day, 126 billion m³/yr, USD 39 bn |
| Todini & Pilati (1988) | The global gradient algorithm |
| Alperovits & Shamir, *Water Resour. Res.* (1977) | The Two-Loop benchmark and its published optimum |
| Fujiwara & Khang (1990) | The Hanoi benchmark (referenced; its full node table is not reproduced here) |
| FAVAD literature | N1 from 0.5 to 2.79, median near 1.15; the same leak varies with pressure |
| IWA water balance, UARL and ILI | The standard loss accounting |
| UK water industry night-use practice | ~1.7 litres per property per hour, and why that assumption is the fragile one |

MIT.
