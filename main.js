/**
 * main.js — Multi-Channel Memory Telemetry Harness
 *
 * WHAT CHANGED vs. the original:
 *   - SGA / OPGA classes and their parameters are UNTOUCHED.
 *   - Only the orchestration layer (this file) has been redesigned.
 *
 * MEASUREMENT CHANNELS (all new):
 *   A  High-resolution heap time-series  — performance.memory every generation
 *   B  GC-pause inference                — PerformanceObserver longtask + long-animation-frame
 *   C  Allocation counters               — lightweight global counter incremented at every
 *                                          Matrix construction (the only "algorithm-side touch":
 *                                          a single ++ in Matrix's constructor wrapper below)
 *   D  Frame-timing disruption           — requestAnimationFrame inter-frame delta
 *   E  Retained-set audit (end-of-seed)  — window.gc() + performance.memory snapshot
 *      (Channel E' — measureUserAgentSpecificMemory if COOP/COEP is available)
 *
 * ORCHESTRATION CHANGES:
 *   - One warm-up seed (seed+0) is run and DISCARDED before the 5 measured seeds.
 *   - The 5 measured seeds run back-to-back in ONE TAB, no reload, accumulating any
 *     retained state — this is the deliberate stressor (Blackburn et al. DaCapo 2006).
 *   - Generations are driven by requestAnimationFrame, not a tight for-loop, so V8
 *     can interleave GC work between ticks (Degenbaev et al. 2016, ACM Queue).
 *   - Results are reported as p50/p95/p99 + mean +/- 95% CI (Georges et al. OOPSLA 2007).
 *
 * CHROME FLAGS REQUIRED (document in Chapter III §Konfigurasi Lingkungan):
 *   --enable-precise-memory-info          removes 10 MB bucket quantisation
 *   --js-flags=--expose-gc                enables window.gc() for retained-set snapshots
 *   --enable-experimental-web-platform-features   enables LoAF entries
 */

import * as THREE from 'three';
import { Matrix }          from './matrix.js';
import SGA, { TILE_TYPES } from './sga.js';
import OPGA                 from './opga.js';
import OPGA_NoShrink         from './opga_no_ps.js';
import { setSeed }         from './seeded-random.js';

// =============================================================================
// CRASH-EXPERIMENT MODE
// Dipicu dari harness lewat window.__runOneSeed(). Menjalankan SATU seed
// tanpa warm-up, dengan grid/populasi parametrik, dan memancarkan sinyal
// __RUN_DONE__ / __LAST_METRICS__ untuk dibaca sweep harness.
// =============================================================================
const CRASH_MODE       = true;   // true = eksperimen memory-limited crash
const CRASH_POP        = 300;    // populationSize untuk stress workload
const CRASH_W          = 32;     // grid width
const CRASH_H          = 32;     // grid height
const CRASH_TIGHTLOOP  = true;   // true = loop ketat (tekanan cepat), false = rAF

// =============================================================================
// THREE.js scene setup  (unchanged from original)
// =============================================================================
// =============================================================================
// THREE.js scene setup  (dibuat opsional — crash mode tidak butuh rendering)
// =============================================================================
let scene = null, camera = null, renderer = null, gridGroup = null;
let _renderAvailable = false;

// Elemen DOM & display — dideklarasikan di scope modul agar hidup di seluruh file.
// Di headless (tanpa index.html lengkap) elemen bisa null; itu ditoleransi.
const startSgaButton          = document.getElementById('start-sga');
const startOpgaButton         = document.getElementById('start-opga');
const startOpgaNoShrinkButton = document.getElementById('start-opga-no-shrink');
const seedInput               = document.getElementById('seed-input');
const levelCountInput         = document.getElementById('level-count-input');
const fitnessDisplay          = document.getElementById('fitness-display');

try {
    scene    = new THREE.Scene();
    camera   = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 1000);
    renderer = new THREE.WebGLRenderer();
    renderer.setSize(window.innerWidth, window.innerHeight);
    document.body.appendChild(renderer.domElement);
    camera.position.z = 50;

    gridGroup = new THREE.Group();   // assignment ke variabel modul (tanpa let)
    scene.add(gridGroup);
    _renderAvailable = true;
} catch (e) {
    console.warn('[Render] WebGL tidak tersedia, rendering dinonaktifkan:', e.message);
}


// =============================================================================
// CHANNEL C — global allocation counter
//
// We patch Matrix.prototype.init from outside Matrix.js so Matrix.js stays
// completely unmodified.  The patch adds one integer increment per Matrix
// construction — O(1) overhead, dwarfed by the deep-copy cost that already
// exists in SGA.eClone().
//
// WHY THIS IS NOT AN ALGORITHM CHANGE:
//   It does not alter any computation inside SGA or OPGA.
//   It is equivalent to placing a counting sensor on the factory floor —
//   the factory's output is identical, we only count how many units roll off.
// =============================================================================
let _allocationCounter = 0;   // total Matrix objects constructed this seed
let _cellCounter       = 0;   // total cells written (allocations x width x height)

// Patch idempoten: jangan bungkus dua kali (mis. akibat Vite HMR / evaluasi ganda).
if (!Matrix.prototype.init.__patched) {
    const _OriginalMatrixInit = Matrix.prototype.init;
    Matrix.prototype.init = function (...args) {
        _allocationCounter++;
        _cellCounter += (this.width || 10) * (this.height || 10);
        return _OriginalMatrixInit.apply(this, args);
    };
    Matrix.prototype.init.__patched = true;   // penanda agar tidak dipatch ulang
}
function resetAllocationCounters() {
    _allocationCounter = 0;
    _cellCounter       = 0;
}

// =============================================================================
// CHANNEL B — GC-pause inference via PerformanceObserver
//
// V8 major (mark-compact) GC runs on the main thread and shows up as longtask
// entries > 50 ms.  The Long Animation Frames (LoAF) API additionally exposes
// blockingDuration — the unattributed main-thread work within a frame, which
// includes V8 GC work.
//
// Both observers are created ONCE at startup and are active across all seeds.
// Per-seed slicing uses the performance.now() timestamps recorded at each
// seed's start and end.
// =============================================================================
const _pauseEntries = [];   // raw pause-like entries across the whole session

function attachPauseObservers() {
    // longtask — fires for any main-thread task > 50 ms (includes major GC)
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                _pauseEntries.push({
                    type:             'longtask',
                    startTime:        entry.startTime,
                    duration:         entry.duration,
                    blockingDuration: entry.blockingDuration ?? entry.duration,
                });
            }
        }).observe({ type: 'longtask', buffered: true });
    } catch (e) {
        console.warn('[Telemetry] longtask observer unavailable:', e.message);
    }

    // long-animation-frame — Chrome 123+; exposes blockingDuration per frame
    try {
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                _pauseEntries.push({
                    type:             'long-animation-frame',
                    startTime:        entry.startTime,
                    duration:         entry.duration,
                    blockingDuration: entry.blockingDuration ?? 0,
                });
            }
        }).observe({ type: 'long-animation-frame', buffered: true });
    } catch (e) {
        console.warn('[Telemetry] long-animation-frame observer unavailable:', e.message);
    }
}

/** Return pause entries whose startTime falls within [startMs, endMs]. */
function collectPausesInRange(startMs, endMs) {
    return _pauseEntries.filter(
        e => e.type === 'longtask' &&
             e.startTime >= startMs && (e.startTime + e.duration) <= endMs
    );
}

// =============================================================================
// CHANNEL A — high-resolution heap sampler
// =============================================================================
function sampleHeap() {
    if (!performance.memory) return null;
    return {
        t:     performance.now(),
        used:  performance.memory.usedJSHeapSize,
        total: performance.memory.totalJSHeapSize,
        limit: performance.memory.jsHeapSizeLimit,
    };
}

// =============================================================================
// CHANNEL D — frame-timing tracker
//
// One requestAnimationFrame tick per generation means each generation is
// exactly one frame.  Inter-frame delta > 16.67 ms = a dropped frame.
// This directly measures WebGL responsiveness disruption caused by GC pauses.
// =============================================================================
const FRAME_BUDGET_MS = 1000 / 60;  // 16.67 ms

function makeFrameTracker() {
    let _prev    = null;
    let _dropped = 0;
    let _maxDt   = 0;
    const _deltas = [];

    return {
        tick(now) {
            if (_prev !== null) {
                const dt = now - _prev;
                _deltas.push(dt);
                if (dt > FRAME_BUDGET_MS) _dropped++;
                if (dt > _maxDt) _maxDt = dt;
            }
            _prev = now;
        },
        report() {
            const mean = _deltas.length
                ? _deltas.reduce((a, b) => a + b, 0) / _deltas.length
                : 0;
            return { droppedFrames: _dropped, maxFrameMs: _maxDt, meanFrameMs: mean };
        },
    };
}

// =============================================================================
// CHANNEL E — retained-set snapshot
//
// Called once at the END of each seed (not between generations) to avoid
// polluting timing measurements with forced-GC overhead.
// Requires --js-flags=--expose-gc for window.gc().
// Requires COOP + COEP for measureUserAgentSpecificMemory().
// =============================================================================
async function retainedSetSnapshot() {
    if (typeof window.gc === 'function') window.gc();  // flush short-lived garbage

    const result = { gcAvailable: typeof window.gc === 'function' };

    const snap = sampleHeap();
    if (snap) {
        result.retainedUsedBytes  = snap.used;
        result.retainedTotalBytes = snap.total;
    }

    if (typeof performance.measureUserAgentSpecificMemory === 'function') {
        try {
            const mem = await performance.measureUserAgentSpecificMemory();
            result.measureUserAgentBytes = mem.bytes;
        } catch (e) {
            result.measureUserAgentBytes = null;
            result.measureUserAgentError = e.message;
        }
    }

    return result;
}

// =============================================================================
// STATISTICS HELPERS
// =============================================================================

/**
 * Allocation rate in MB/s from the heap time-series.
 * Sums only positive deltas (= allocation events) and divides by elapsed time.
 * This captures churn, not steady-state — the key metric that Hertz & Berger
 * (OOPSLA 2005) show drives GC overhead.
 */
function estimateAllocationRateMBs(heapSamples) {
    if (heapSamples.length < 2) return 0;
    let totalAllocated = 0;
    for (let i = 1; i < heapSamples.length; i++) {
        const delta = heapSamples[i].used - heapSamples[i - 1].used;
        if (delta > 0) totalAllocated += delta;
    }
    const durationSec = (heapSamples[heapSamples.length - 1].t - heapSamples[0].t) / 1000;
    return durationSec > 0 ? (totalAllocated / (1024 * 1024)) / durationSec : 0;
}

/**
 * Linear-regression slope of usedJSHeapSize over time (bytes/ms).
 * A positive slope indicates heap growth / potential retention leak.
 */
function heapGrowthSlope(heapSamples) {
    const n = heapSamples.length;
    if (n < 2) return 0;
    const xs = heapSamples.map(s => s.t);
    const ys = heapSamples.map(s => s.used);
    const xMean = xs.reduce((a, b) => a + b, 0) / n;
    const yMean = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) {
        num += (xs[i] - xMean) * (ys[i] - yMean);
        den += (xs[i] - xMean) ** 2;
    }
    return den === 0 ? 0 : num / den;
}

/** p-th percentile of a sorted numeric array (0-100). */
function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function tCritical(df) {
    const T = {1:12.706,2:4.303,3:3.182,4:2.776,5:2.571,10:2.228,
               15:2.131,20:2.086,25:2.060,29:2.045,30:2.042};
    if (T[df]) return T[df];
    if (df > 30) return 1.96;              // aproksimasi normal
    const keys = Object.keys(T).map(Number).sort((a,b)=>a-b);
    return T[keys.find(k => k >= df)] ?? 2.045;
}

/**
 * 95% CI half-width using Student-t.
 * Georges et al. (OOPSLA 2007) recommend this for small-sample benchmarks.
 * t critical: df=1→12.706, df=2→4.303, df=3→3.182, df=4→2.776
 */
function ci95(values) {
    const n = values.length;
    if (n < 2) return 0;
    const mean     = values.reduce((a, b) => a + b, 0) / n;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1);
    const se       = Math.sqrt(variance / n);
    const t        = tCritical(n - 1);
    return t * se;
}

/** Aggregate N seed records into mean/CI/percentile per metric. */
function aggregateSeedReports(reports) {
    if (reports.length === 0) return {};

    const keys = [
        'peakUsedMB', 'finalRetainedMB', 'allocRateMBs',
        'heapGrowthSlopeKBs', 'runtimeMs', 'allocCount',
        'cellCount', 'allocBytesEstMB', 'longTaskCount',
        'droppedFrames', 'maxFrameMs',
        'pauseP50ms', 'pauseP95ms', 'pauseP99ms', 'pauseMaxMs', 'totalPauseMs',
    ];

    const agg = {};
    for (const k of keys) {
        const vals = reports.map(r => r[k] ?? 0);
        const sorted = [...vals].sort((a, b) => a - b);
        const mean   = vals.reduce((a, b) => a + b, 0) / vals.length;
        agg[k] = {
            mean,
            ci95:   ci95(vals),
            median: percentile(sorted, 50),
            min:    sorted[0],
            max:    sorted[sorted.length - 1],
            values: vals,
        };
    }
    return agg;
}

// =============================================================================
// CORE SEED RUNNER
//
// Runs exactly one full GA seed (2000 generations) and returns a telemetry
// record.  One generation per requestAnimationFrame tick so:
//   (a) V8 idle-time GC can interleave between ticks (Degenbaev et al. 2016).
//   (b) Frame-timing disruption by stop-the-world GC is captured in Channel D.
//   (c) PerformanceObserver callbacks fire between ticks (async-safe).
// =============================================================================
function _runSeedWithGrid(AlgoClass, seed, pop = 50, width = 30, height = 30) {
    return new Promise(resolve => {
        setSeed(seed);
        const algo = new AlgoClass(pop, width, height);   // parametrik
        algo.initializePopulation();

        const GENERATIONS  = 2000;
        const seedStartMs  = performance.now();
        const heapSamples  = [];
        const frameTracker = makeFrameTracker();

        resetAllocationCounters();
        if (typeof window !== 'undefined') window.__RUN_DONE__ = false;

        let gen = 0;

        // ── penyelesaian seed: dipakai kedua jalur (rAF & tight-loop) ────────
        function finishSeed() {
            const seedEndMs = performance.now();
            retainedSetSnapshot().then(retained => {
                const pauses         = collectPausesInRange(seedStartMs, seedEndMs);
                const pauseDurations = pauses.map(e => e.duration).sort((a, b) => a - b);
                const totalPauseMs   = pauseDurations.reduce((s, d) => s + d, 0);

                const usedValues = heapSamples.map(s => s.used);
                const peakUsed   = usedValues.length ? Math.max(...usedValues) : 0;

                const allocCount    = _allocationCounter;
                const cellCount     = _cellCounter;
                const allocBytesEst = allocCount * 56 + cellCount * 8;

                const frameReport = frameTracker.report();
                const best        = algo.getBestIndividual();

                const record = {
                    seed,
                    fitness:            best?.fitness ?? 0,
                    _bestGrid:          best?.individual ?? null,
                    runtimeMs:          seedEndMs - seedStartMs,
                    peakUsedMB:         peakUsed / (1024 * 1024),
                    finalRetainedMB:    (retained.retainedUsedBytes ?? 0) / (1024 * 1024),
                    allocRateMBs:       estimateAllocationRateMBs(heapSamples),
                    heapGrowthSlopeKBs: heapGrowthSlope(heapSamples) * 1000 / 1024,
                    heapSamples,
                    pauseDurations,
                    longTaskCount:      pauses.length,
                    pauseP50ms:         percentile(pauseDurations, 50),
                    pauseP95ms:         percentile(pauseDurations, 95),
                    pauseP99ms:         percentile(pauseDurations, 99),
                    pauseMaxMs:         pauseDurations[pauseDurations.length - 1] ?? 0,
                    totalPauseMs,
                    allocCount,
                    cellCount,
                    allocBytesEstMB:    allocBytesEst / (1024 * 1024),
                    droppedFrames:      frameReport.droppedFrames,
                    maxFrameMs:         frameReport.maxFrameMs,
                    meanFrameMs:        frameReport.meanFrameMs,
                    ...retained,
                };

                if (typeof window !== 'undefined') {
                    window.__LAST_METRICS__ = {
                        seed,
                        peakUsedMB:      record.peakUsedMB,
                        finalRetainedMB: record.finalRetainedMB,
                        totalPauseMs:    record.totalPauseMs,
                        longTaskCount:   record.longTaskCount,
                        runtimeMs:       record.runtimeMs,
                        genPerSec:       (2000 / (record.runtimeMs / 1000)),          // throughput
                        gcTimeFraction:  record.totalPauseMs / record.runtimeMs,      // fraksi waktu-di-GC
                        completedGens:   2000,
                    };
                    window.__RUN_DONE__ = true;
                }

                resolve(record);
            });
        }

        // ── Jalur A: tight-loop (mode crash) ─────────────────────────────────
        if (CRASH_MODE && CRASH_TIGHTLOOP) {
            // Batch beberapa generasi lalu yield sebentar, agar observer &
            // heap sampler tetap bekerja tanpa memberi V8 banyak idle-GC.
            const BATCH = 50;
            function chunk() {
                const end = Math.min(gen + BATCH, GENERATIONS);
                for (; gen < end; gen++) {
                    algo.evolve();
                    const snap = sampleHeap();
                    if (snap) heapSamples.push(snap);
                    if ((gen + 1) % 50 === 0) {
                        console.log('GEN:' + (gen+1));
                    }
                }
                if (gen < GENERATIONS) setTimeout(chunk, 0);   // yield minimal
                else finishSeed();
            }
            chunk();
            return;
        }

        // ── Jalur B: satu generasi per rAF (eksperimen normal) ───────────────
        function step(now) {
            frameTracker.tick(now);
            if (gen < GENERATIONS) {
                algo.evolve();
                const snap = sampleHeap();
                if (snap) heapSamples.push(snap);
                gen++;
                if (gen % 50 === 0) console.log(`GEN:${gen}`);
                requestAnimationFrame(step);
            } else {
                finishSeed();
            }
        }
        requestAnimationFrame(step);
    });
}

let LEVEL_COUNT  = 30;
const WARMUP_SEEDS = 1;   // discarded — lets JIT and inline-caches stabilise

let _running = false;   // prevent concurrent button presses

async function _runAndRender(AlgoClass, algoName, baseSeed) {
    // ── Warm-up (discarded) ──────────────────────────────────────────────────
    fitnessDisplay.textContent = `[${algoName}] Warming up (seed ${baseSeed})…`;
    for (let w = 0; w < WARMUP_SEEDS; w++) {
        await _runSeedWithGrid(AlgoClass, baseSeed + w);
    }

    // ── Measured seeds ───────────────────────────────────────────────────────
    const seedReports = [];
    const bestGrids   = [];

    for (let s = 0; s < LEVEL_COUNT; s++) {
        const seed = baseSeed + WARMUP_SEEDS + s;
        fitnessDisplay.textContent = `[${algoName}] Measuring seed ${s + 1} / ${LEVEL_COUNT} (seed=${seed})…`;
        performance.mark(`seed-${algoName}-${s}-start`);

        const record = await _runSeedWithGrid(AlgoClass, seed);
        seedReports.push(record);
        if (record._bestGrid) bestGrids.push(record._bestGrid);

        console.log(
            `[${algoName}] seed=${seed}` +
            `  fitness=${record.fitness.toFixed(4)}` +
            `  peakHeap=${record.peakUsedMB.toFixed(2)} MB` +
            `  retained=${record.finalRetainedMB.toFixed(2)} MB` +
            `  allocRate=${record.allocRateMBs.toFixed(2)} MB/s` +
            `  slope=${record.heapGrowthSlopeKBs.toFixed(2)} KB/s` +
            `  longTasks=${record.longTaskCount}` +
            `  p50pause=${record.pauseP50ms.toFixed(1)} ms` +
            `  p95pause=${record.pauseP95ms.toFixed(1)} ms` +
            `  p99pause=${record.pauseP99ms.toFixed(1)} ms` +
            `  maxPause=${record.pauseMaxMs.toFixed(1)} ms` +
            `  dropped=${record.droppedFrames}` +
            `  allocs=${record.allocCount}` +
            `  allocEst=${record.allocBytesEstMB.toFixed(2)} MB` +
            `  runtime=${record.runtimeMs.toFixed(0)} ms`
        );

        performance.mark(`seed-${algoName}-${s}-end`);
    }

    // ── Aggregate + display ──────────────────────────────────────────────────
    const agg = aggregateSeedReports(seedReports);
    _logAggregateReport(algoName, agg);
    _updateDisplay(algoName, seedReports, agg);
    if (_renderAvailable && !CRASH_MODE) renderMultipleGrids(bestGrids);
}

// =============================================================================
// LOGGING
// =============================================================================
function _logAggregateReport(name, agg) {
    const fmt = (k, unit = '') => {
        const a = agg[k];
        if (!a) return `  ${k}: no data`;
        return `  ${k}: mean=${a.mean.toFixed(3)}${unit}  ±CI95=${a.ci95.toFixed(3)}` +
               `  p50=${a.median.toFixed(3)}${unit}  min=${a.min.toFixed(3)}${unit}  max=${a.max.toFixed(3)}${unit}`;
    };

    console.group(`[${name}] AGGREGATE — ${LEVEL_COUNT} seeds (Georges et al. OOPSLA 2007 methodology)`);
    console.log(fmt('peakUsedMB',           ' MB'));
    console.log(fmt('finalRetainedMB',      ' MB'));
    console.log(fmt('allocRateMBs',         ' MB/s'));
    console.log(fmt('heapGrowthSlopeKBs',   ' KB/s'));
    console.log(fmt('allocCount',           ' objects'));
    console.log(fmt('allocBytesEstMB',      ' MB (est)'));
    console.log(fmt('longTaskCount',        ''));
    console.log(fmt('pauseP50ms',           ' ms'));
    console.log(fmt('pauseP95ms',           ' ms'));
    console.log(fmt('pauseP99ms',           ' ms'));
    console.log(fmt('pauseMaxMs',           ' ms'));
    console.log(fmt('totalPauseMs',         ' ms'));
    console.log(fmt('droppedFrames',        ''));
    console.log(fmt('maxFrameMs',           ' ms'));
    console.log(fmt('runtimeMs',            ' ms'));

    // Raw JSON for reproducible archiving
    const raw = Object.fromEntries(
        Object.entries(agg).map(([k, v]) => [k, v.values])
    );
    console.log(`[${name}] RAW JSON (copy to spreadsheet):`);
    console.log(JSON.stringify(raw, null, 2));
    console.groupEnd();
}

function _updateDisplay(algoName, reports, agg) {
    if (!fitnessDisplay) return;   // headless mode tolerates missing UI
    const avgFitness = (reports.reduce((s, r) => s + r.fitness, 0) / reports.length).toFixed(4);
    const p = (k, dec = 2) => agg[k]?.mean.toFixed(dec) ?? 'N/A';

    fitnessDisplay.textContent =
        `[${algoName}] fitness=${avgFitness} | ` +
        `peakHeap=${p('peakUsedMB')} MB | ` +
        `retained=${p('finalRetainedMB')} MB | ` +
        `allocRate=${p('allocRateMBs')} MB/s | ` +
        `slope=${p('heapGrowthSlopeKBs')} KB/s | ` +
        `longTasks=${p('longTaskCount', 1)} | ` +
        `p95pause=${p('pauseP95ms')} ms | ` +
        `dropped=${p('droppedFrames', 1)} frames`;
}

// =============================================================================
// BUTTON HANDLERS
// =============================================================================
async function runSGA(baseSeed) {
    if (_running) return;
    _running = true;
    startSgaButton.disabled = true;
    startOpgaButton.disabled = true;
    if (startOpgaNoShrinkButton) startOpgaNoShrinkButton.disabled = true;
    try {
        await _runAndRender(SGA, 'SGA', baseSeed);
    } finally {
        _running = false;
        _refreshButtonState();
    }
}

async function runOPGA(baseSeed) {
    if (_running) return;
    _running = true;
    startSgaButton.disabled = true;
    startOpgaButton.disabled = true;
    if (startOpgaNoShrinkButton) startOpgaNoShrinkButton.disabled = true;
    try {
        await _runAndRender(OPGA, 'OPGA', baseSeed);
    } finally {
        _running = false;
        _refreshButtonState();
    }
}

async function runOPGA_NoShrink(baseSeed) {
    if (_running) return;
    _running = true;
    startSgaButton.disabled = true;
    startOpgaButton.disabled = true;
    if (startOpgaNoShrinkButton) startOpgaNoShrinkButton.disabled = true;
    try {
        await _runAndRender(OPGA_NoShrink, 'OPGA(no-shrink)', baseSeed);
    } finally {
        _running = false;
        _refreshButtonState();
    }
}

// Both fields must be filled (and the level count must be a positive integer)
// before any GA can be started.
function _inputsValid() {
    const seedValid  = seedInput.value.trim() !== '';
    const levelCount = parseInt(levelCountInput.value, 10);
    const levelValid = levelCountInput.value.trim() !== '' && Number.isInteger(levelCount) && levelCount >= 1;
    return seedValid && levelValid;
}

function _refreshButtonState() {
    const enabled = !_running && _inputsValid();
    if (startSgaButton)          startSgaButton.disabled = !enabled;
    if (startOpgaButton)         startOpgaButton.disabled = !enabled;
    if (startOpgaNoShrinkButton) startOpgaNoShrinkButton.disabled = !enabled;
}

seedInput.addEventListener('input', _refreshButtonState);
levelCountInput.addEventListener('input', _refreshButtonState);
_refreshButtonState();   // set initial (disabled) state

if (startSgaButton) startSgaButton.addEventListener('click', () => {
    if (!_inputsValid()) return;
    LEVEL_COUNT = parseInt(levelCountInput.value, 10);
    const seed = parseInt(seedInput.value, 10) || 0;
    runSGA(seed);
});

if (startOpgaButton) startOpgaButton.addEventListener('click', () => {
    if (!_inputsValid()) return;
    LEVEL_COUNT = parseInt(levelCountInput.value, 10);
    const seed = parseInt(seedInput.value, 10) || 0;
    runOPGA(seed);
});

if (startOpgaNoShrinkButton) {
    startOpgaNoShrinkButton.addEventListener('click', () => {
        if (!_inputsValid()) return;
        LEVEL_COUNT = parseInt(levelCountInput.value, 10);
        const seed = parseInt(seedInput.value, 10) || 0;
        runOPGA_NoShrink(seed);
    });
}

// =============================================================================
// RENDERING (unchanged from original)
// =============================================================================
function getColorForTile(tileType) {
    switch (tileType) {
        case TILE_TYPES.EMPTY:  return 0xffffff;
        case TILE_TYPES.WALL:   return 0x808080;
        case TILE_TYPES.HAZARD: return 0xff0000;
        case TILE_TYPES.ITEM:   return 0xffff00;
        case TILE_TYPES.START:  return 0x00ff00;
        case TILE_TYPES.END:    return 0x0000ff;
        default:                return 0x000000;
    }
}

// Keep the last-rendered grids so we can re-layout on viewport resize.
let _lastRenderedGrids = [];

function renderMultipleGrids(individuals) {
    if (!_renderAvailable) return;
    _lastRenderedGrids = individuals;

    while (gridGroup.children.length > 0) {
        const obj = gridGroup.children[0];
        obj.geometry.dispose();
        obj.material.dispose();
        gridGroup.remove(obj);
    }

    const valid = individuals.filter(Boolean);
    if (valid.length === 0) {
        gridGroup.scale.set(1, 1, 1);
        gridGroup.position.set(0, 0, 0);
        return;
    }

    const geometry = new THREE.PlaneGeometry(1, 1);
    const gap      = 2;

    // Cell size for the layout grid = largest level (so varying sizes still align).
    const cellW = Math.max(...valid.map(ind => ind.width));
    const cellH = Math.max(...valid.map(ind => ind.height));
    const stepX = cellW + gap;
    const stepY = cellH + gap;

    // Choose a column count whose layout aspect ratio roughly matches the screen,
    // so the levels pack into a balanced block instead of one long row.
    const aspect = camera.aspect;
    const n      = valid.length;
    let cols = Math.round(Math.sqrt((n * aspect * stepY) / stepX));
    cols     = Math.max(1, Math.min(cols, n));
    const rows = Math.ceil(n / cols);

    const layoutWidth  = cols * stepX - gap;
    const layoutHeight = rows * stepY - gap;

    for (let idx = 0; idx < n; idx++) {
        const individual = valid[idx];
        const col = idx % cols;
        const row = Math.floor(idx / cols);

        // Top-left corner of this cell, with the whole block centered on the origin.
        const cellOriginX = -layoutWidth / 2 + col * stepX;
        const cellOriginY =  layoutHeight / 2 - row * stepY;

        for (let i = 0; i < individual.height; i++) {
            for (let j = 0; j < individual.width; j++) {
                const color    = getColorForTile(individual.get(j, i));
                const material = new THREE.MeshBasicMaterial({ color });
                const plane    = new THREE.Mesh(geometry, material);
                plane.position.x = cellOriginX + j + 0.5;
                plane.position.y = cellOriginY - i - 0.5;
                gridGroup.add(plane);
            }
        }
    }

    // Scale the whole block so it always fits inside the camera's visible area.
    const distance      = camera.position.z;                       // grids sit at z = 0
    const visibleHeight = 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    const visibleWidth  = visibleHeight * camera.aspect;
    const margin        = 0.9;                                     // leave a 10% border
    const scale = Math.min(
        (visibleWidth  * margin) / layoutWidth,
        (visibleHeight * margin) / layoutHeight
    );

    gridGroup.scale.set(scale, scale, 1);
    gridGroup.position.set(0, 0, 0);
}

// =============================================================================
// STARTUP
// =============================================================================
attachPauseObservers();   // Channel B — must fire before any GA runs
// Dipanggil harness via page.evaluate('window.__runOneSeed("SGA", 1005)')
if (typeof window !== 'undefined') {
    const _ALGOS = { SGA, OPGA, 'OPGA_nosh': OPGA_NoShrink };
    window.__runOneSeed = async function (algoName, seed) {
        const Algo = _ALGOS[algoName];
        if (!Algo) throw new Error('algo tak dikenal: ' + algoName);
        window.__RUN_DONE__   = false;
        window.__LAST_METRICS__ = null;
        const rec = await _runSeedWithGrid(Algo, seed, CRASH_POP, CRASH_W, CRASH_H);
        return { seed: rec.seed, peakUsedMB: rec.peakUsedMB, runtimeMs: rec.runtimeMs };
    };
}

// Keep the camera/renderer in sync with the viewport, and re-fit the levels.
window.addEventListener('resize', () => {
    if (!_renderAvailable) return;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    if (_lastRenderedGrids.length > 0) renderMultipleGrids(_lastRenderedGrids);
});

let _renderLoopOn = !CRASH_MODE && _renderAvailable;   // jangan pernah nyala di crash mode
function animate() {
    if (!_renderLoopOn) return;
    requestAnimationFrame(animate);
    if (_renderAvailable) renderer.render(scene, camera);
}

if (_renderLoopOn) animate();
// saat CRASH_MODE, matikan:
if (CRASH_MODE) _renderLoopOn = false;