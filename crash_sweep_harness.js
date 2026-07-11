/**
 * crash_sweep_harness.js
 * -----------------------------------------------------------------------------
 * Eksperimen "memory-limited crash" tingkat web (V8 heap cap).
 * Membatasi old space V8 via --max-old-space-size (+ opsional --max-semi-space-size),
 * lalu menyapu plafon memori x varian x seed untuk memetakan ambang bertahan/crash.
 *
 * KLASIFIKASI KELUARAN:
 *   survived  -> window.__RUN_DONE__ === true sebelum crash/stall
 *   crashed   -> renderer mati (OOM "Aw Snap"), terdeteksi via ping aktif / event
 *   stalled   -> tidak crash & tidak selesai; heartbeat GEN: berhenti maju
 *                (indikasi GC thrashing / near-hang) atau melewati RUN_TIMEOUT_MS
 *
 * PRASYARAT
 *   1) node >= 18, lalu:  npm install puppeteer
 *   2) Sajikan APE lewat HTTP. Contoh dev server Vite di http://localhost:5173
 *   3) Instrumentasi main.js:
 *        - window.__runOneSeed(algoName, seed)  -> menjalankan SATU seed
 *        - console.log('GEN:' + gen ...)         -> heartbeat (idealnya tiap 10 gen)
 *        - window.__RUN_DONE__   = true          -> di akhir seed
 *        - window.__LAST_METRICS__ = {...}        -> metrik seed yang bertahan
 *        - Nonaktifkan window.gc() paksa (luncurkan tanpa --expose-gc).
 *
 * JALANKAN
 *   node crash_sweep_harness.js
 *   Hasil ditulis progresif ke crash_results.json dan crash_results.csv
 * -----------------------------------------------------------------------------
 */

const puppeteer = require('puppeteer');
const fs = require('fs');

// ==== SESUAIKAN BAGIAN INI DENGAN APE ANDA ===================================
const APE_URL = 'http://localhost:5173';

// Nama varian harus cocok dengan peta _ALGOS di window.__runOneSeed (main.js).
const VARIANTS = [
  { name: 'SGA',       evalName: 'SGA' },
  { name: 'OPGA_nosh', evalName: 'OPGA_nosh' },
  { name: 'OPGA_sh',   evalName: 'OPGA' },
];

// buat array dari 1-30
const SEEDS = [...Array(30).keys()].map((x) => x + 1);

// Plafon old-space V8 (MB). Sapu beberapa nilai untuk mencari titik pisah varian.
const LIMITS_MB = [64, 32, 24, 20, 18, 16, 14];

// Paksa young-gen kecil agar churn transien cepat promote ke old space.
// null / 0 / '' = tidak dipakai. Isi angka kecil (mis. 2) bila SGA sulit crash.
const SEMI_SPACE_MB = 0;

// Jaring stall. JANGAN 0 (di Puppeteer 0 = tak terhingga -> bisa menggantung).
const RUN_TIMEOUT_MS = 5 * 60 * 1000;   // 5 menit

// Interval ping aktif untuk mendeteksi renderer mati (OOM) tanpa buka DevTools.
const LIVENESS_POLL_MS = 1000;

// Batas waktu tiap ping. Renderer OOM sering TIDAK emit 'crash' & TIDAK reject —
// sesi CDP hanya diam, sehingga evaluate menggantung selamanya (protocolTimeout:0).
// Karena itu ping yang tak balas dalam PING_TIMEOUT_MS dihitung "tidak responsif".
const PING_TIMEOUT_MS   = 5000;
// Berapa ping tak-responsif berturut-turut sebelum divonis mati (lindungi dari
// satu batch sinkron yang kebetulan lama). 2 x (1s interval + 5s timeout) ~= 12s.
const PING_FAILS_TO_DIE = 2;

// Ambang "stall": jika heartbeat GEN: tak maju selama ini, anggap near-hang.
const STALL_SILENCE_MS = 45 * 1000;     // 45 detik tanpa kemajuan generasi
// ============================================================================

function buildJsFlags(limitMb) {
  const flags = [`--max-old-space-size=${limitMb}`];
  if (SEMI_SPACE_MB) flags.push(`--max-semi-space-size=${SEMI_SPACE_MB}`);
  return `--js-flags=${flags.join(' ')}`;
}

/**
 * Ping aktif dengan BATAS WAKTU. Selama renderer hidup, evaluate('1') balas cepat.
 * Saat renderer OOM/mati, evaluate bisa (a) reject, atau (b) MENGGANTUNG selamanya
 * (protocolTimeout:0 + sesi CDP diam) — kasus (b) inilah yang bikin harness beku.
 * Keduanya dianggap "tidak responsif". Setelah PING_FAILS_TO_DIE kali berturut-turut
 * tak responsif -> panggil onDead(). Mengembalikan fungsi stop().
 */
function startLivenessPoll(page, onDead, intervalMs) {
  let stopped = false;
  let fails = 0;
  (async () => {
    while (!stopped) {
      await new Promise((r) => setTimeout(r, intervalMs));
      if (stopped) break;
      // race evaluate vs timeout: 'ok' | 'reject' | 'timeout'
      const ping = page.evaluate('1').then(() => 'ok', () => 'reject');
      const timeo = new Promise((r) => setTimeout(() => r('timeout'), PING_TIMEOUT_MS));
      const res = await Promise.race([ping, timeo]);
      if (stopped) break;
      if (res === 'ok') { fails = 0; continue; }
      if (++fails >= PING_FAILS_TO_DIE) { onDead(new Error('ping ' + res)); return; }
    }
  })();
  return () => { stopped = true; };
}

async function runOne(limitMb, variant, seed) {
  const browser = await puppeteer.launch({
    headless: true,
    protocolTimeout: 0,
    args: [
      buildJsFlags(limitMb),
      '--enable-precise-memory-info',
      '--use-gl=angle',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
      '--no-sandbox',
    ],
  });

  // ---- state per-run: DEKLARASIKAN SEBELUM handler apa pun (hindari TDZ) ----
  let lastGen = 0;
  let lastGenAtMs = Date.now();      // kapan terakhir GEN: maju (untuk deteksi stall)
  let crashed = false;
  let stopPoll = () => {};
  let closingIntentionally = false;  // true saat kita sendiri menutup browser di akhir

  const page = await browser.newPage();

  // Diagnostik jaringan / konsol halaman
  page.on('requestfailed', (req) =>
    console.log('  [requestfailed]', req.url(), req.failure()?.errorText));
  page.on('response', (res) => {
    if (res.status() >= 400) console.log('  [http', res.status() + ']', res.url());
  });
  // OOM di Chrome sering muncul sebagai JS exception (alokasi off-heap: typed array
  // / ArrayBuffer) BUKAN sad-tab. Perlakukan pesan-pesan ini sebagai crash juga.
  const OOM_RE = /out of memory|array buffer allocation failed|invalid (array|string) length|reached heap limit|call_and_retry_last|fatal.*oom/i;
  page.on('pageerror', (err) => console.log('  [pageerror]', err.message));
  page.on('console', (msg) => {
    const text = msg.text();
    console.log('  [page]', text);
    const m = text.match(/GEN:(\d+)/);
    if (m) { lastGen = parseInt(m[1], 10); lastGenAtMs = Date.now(); }
  });

  // ---- sinyal crash: hanya sinyal yang benar-benar spesifik ke renderer ini ----
  //  1) 'crash'  : sad-tab / "Aw Snap" (OOM on-heap -> FatalProcessOutOfMemory). Definitif.
  //  2) pageerror: OOM off-heap yang muncul sebagai RangeError (tidak men-sad-tab).
  //  3) liveness : backstop bila renderer dibunuh OS tanpa emit 'crash'.
  // CATATAN: 'close' & browser.'targetdestroyed' SENGAJA TIDAK dipakai — keduanya
  //   ikut menyala untuk GPU/worker/prerender & saat kita menutup browser sendiri,
  //   sehingga jadi sumber utama false-positive "crashed".
  const crashSignal = new Promise((res) => {
    page.on('crash', () => { console.log('  [detect] page.on(crash)'); crashed = true; res('crashed'); });
    page.on('pageerror', (err) => {
      if (OOM_RE.test(err.message)) { console.log('  [detect] pageerror OOM:', err.message); crashed = true; res('crashed'); }
    });
    stopPoll = startLivenessPoll(page, (e) => {
      if (closingIntentionally || page.isClosed()) return;  // penutupan kita sendiri, bukan crash
      console.log('  [detect] liveness ping gagal:', e?.message);
      crashed = true; res('crashed');
    }, LIVENESS_POLL_MS);
  });

  // ---- detektor stall: heartbeat GEN: berhenti maju tapi tab masih hidup ----
  const stallSignal = new Promise((res) => {
    const iv = setInterval(() => {
      if (crashed) { clearInterval(iv); return; }
      if (Date.now() - lastGenAtMs > STALL_SILENCE_MS && lastGen > 0) {
        clearInterval(iv);
        res('stalled');
      }
    }, 1000);
  });

  let outcome = 'survived';
  try {
    // PENTING: JANGAN `await page.goto` sendirian. Bila renderer OOM saat LOAD
    // (mis. plafon 4MB terlalu kecil untuk memuat three.js), goto menggantung
    // selamanya (protocolTimeout:0) dan Promise.race di bawah tak pernah tercapai.
    // Karena itu seluruh pipeline (load -> picu -> tunggu DONE) dibalapkan
    // melawan crashSignal/stallSignal, dengan timeout eksplisit pada goto.
    const pipeline = page
      .goto(APE_URL, { waitUntil: 'load', timeout: 60000 })
      .then(() => {
        // picu run TANPA await menggantung; reject "Target closed" saat crash diabaikan
        page.evaluate((name, s) => window.__runOneSeed(name, s), variant.evalName, seed)
            .catch(() => {});
        return page.waitForFunction('window.__RUN_DONE__ === true', { timeout: RUN_TIMEOUT_MS });
      })
      .then(() => 'survived')
      .catch((e) => crashed ? 'crashed'
                  : (/timeout/i.test(e.message) ? 'stalled' : 'crashed'));

    outcome = await Promise.race([pipeline, crashSignal, stallSignal]);
  } catch (e) {
    outcome = 'crashed';
  } finally {
    stopPoll();
  }

  // ambil metrik hanya jika bertahan (halaman masih hidup)
  let peakHeap = null, totalPause = null, runtimeMs = null, genPerSec = null, gcFrac = null;
  if (outcome === 'survived') {
    try {
      const m = await page.evaluate('window.__LAST_METRICS__ || null');
      if (m) {
        peakHeap = m.peakUsedMB ?? null;
        totalPause = m.totalPauseMs ?? null;
        runtimeMs = m.runtimeMs ?? null;
        genPerSec = m.genPerSec ?? null;
        gcFrac = m.gcTimeFraction ?? null;
      }
    } catch {}
  }

  closingIntentionally = true;   // supaya reject evaluate saat close TIDAK dibaca sebagai crash
  await browser.close().catch(() => {});
  return {
    limitMb, variant: variant.name, seed, outcome,
    lastGen,                                     // generasi terakhir yang terlihat
    generationAtCrash: (outcome === 'crashed' || outcome === 'stalled') ? lastGen : null,
    peakHeap, totalPause,
    runtimeMs, genPerSec, gcFrac,
  };
}

function toCsvRow(r) {
  return [r.limitMb, r.variant, r.seed, r.outcome,
          r.lastGen ?? '', r.generationAtCrash ?? '',
          r.peakHeap ?? '', r.totalPause ?? '', 
          r.runtimeMs ?? '', r.genPerSec ?? '', r.gcFrac ?? ''].join(',');
}

(async () => {
  const results = [];
  const csvHeader = 'limitMb,variant,seed,outcome,lastGen,generationAtCrash,peakHeap,totalPause,runtimeMs,genPerSec,gcFrac';
  fs.writeFileSync('crash_results.csv', csvHeader + '\n');

  for (const limit of LIMITS_MB) {
    for (const v of VARIANTS) {
      let survived = 0, crashedN = 0, stalledN = 0;
      for (const seed of SEEDS) {
        const r = await runOne(limit, v, seed);
        results.push(r);
        fs.appendFileSync('crash_results.csv', toCsvRow(r) + '\n');
        fs.writeFileSync('crash_results.json', JSON.stringify(results, null, 2));

        if (r.outcome === 'survived') survived++;
        else if (r.outcome === 'crashed') crashedN++;
        else stalledN++;

        console.log(`[${limit}MB] ${v.name} seed=${seed} -> ${r.outcome}` +
                    (r.generationAtCrash ? ` @gen${r.generationAtCrash}` : ''));
      }
      const rate = (survived / SEEDS.length * 100).toFixed(1);
      console.log(`  == ${v.name} @${limit}MB: survive ${survived}/${SEEDS.length} (${rate}%), ` +
                  `crash ${crashedN}, stall ${stalledN}`);
    }
  }
  console.log('Selesai. Lihat crash_results.json & crash_results.csv');
})();