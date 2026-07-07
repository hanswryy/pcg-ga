#!/usr/bin/env python3
# =============================================================================
# analisis_bab5.py
# -----------------------------------------------------------------------------
# Reproduksi lengkap seluruh tabel statistik pada BAB V dari tiga berkas log
# mentah Aplikasi Pendukung Eksperimen (APE):
#     sga_v1_log.txt        -> SGA (baseline)
#     opga_v1_log.txt        -> OPGA (shrink)
#     opga_ns_v1_log.txt     -> OPGA (no-shrink)
#
# Menghasilkan:
#   - Statistik deskriptif per varian  (Tabel V-2, V-3, V-4)  + CI95 (Tabel V-1)
#   - Uji signifikansi berpasangan     (Tabel V-5, V-6)
#   - Penelusuran langkah demi langkah  (Tabel V-5a, V-6a)  <-- 16 langkah
#   - Uji kesetaraan TOST untuk fitness
#
# Ketergantungan: numpy, scipy
#     pip install numpy scipy
# Menjalankan:
#     python3 analisis_bab5.py
# =============================================================================

import re
import json
import numpy as np
from scipy import stats

# -----------------------------------------------------------------------------
# 1) PEMUATAN DATA
# -----------------------------------------------------------------------------
# Setiap log berisi (a) blok "RAW JSON" dengan array per-metrik sepanjang 30
# seed, dan (b) baris per-seed yang memuat fitness. Metrik memori diambil dari
# blok JSON (otoritatif); fitness diambil dari baris per-seed karena tidak
# disertakan di blok JSON.
# -----------------------------------------------------------------------------
def load_log(path):
    txt = open(path, encoding="utf-8", errors="ignore").read()

    # (a) blok RAW JSON: buang prefiks konsol "main.js:NNN " lalu parse
    brace = txt.index("{", txt.index("RAW JSON"))
    raw = re.sub(r"main\.js:\d+\s?", "", txt[brace:])
    data = {k: np.asarray(v, dtype=float) for k, v in json.loads(raw).items()}

    # (b) fitness dari baris per-seed
    data["fitness"] = np.array([float(x) for x in re.findall(r"fitness=([\d.]+)", txt)])
    return data


# -----------------------------------------------------------------------------
# 2) UTILITAS STATISTIK
# -----------------------------------------------------------------------------
def ci95_margin(a):
    """Margin CI95 dengan distribusi Student-t: t(0.975, n-1) * s/sqrt(n)."""
    a = np.asarray(a, float)
    n = a.size
    if n < 2 or a.std(ddof=1) == 0:
        return 0.0
    t = stats.t.ppf(0.975, df=n - 1)          # n=30 -> t = 2.045
    return t * a.std(ddof=1) / np.sqrt(n)


def describe(a):
    """mean, sd, median, min, max, ci95 (Tabel V-1 .. V-4)."""
    a = np.asarray(a, float)
    return dict(
        mean=a.mean(),
        sd=a.std(ddof=1) if a.size > 1 else 0.0,
        median=np.median(a),
        min=a.min(),
        max=a.max(),
        ci95=ci95_margin(a),
    )


def rank_biserial(d):
    """Ukuran efek Wilcoxon: r = (R+ - R-) / (R+ + R-)."""
    d = d[d != 0]                              # buang selisih nol
    ranks = stats.rankdata(np.abs(d))
    r_pos = ranks[d > 0].sum()
    r_neg = ranks[d < 0].sum()
    return (r_pos - r_neg) / (r_pos + r_neg)


def paired_compare(sga, opga):
    """Pipeline lengkap satu metrik (menghasilkan Langkah 1-14 tabel V-5a/6a).
    Gerbang normalitas Shapiro-Wilk memilih paired t-test atau Wilcoxon."""
    sga = np.asarray(sga, float)
    opga = np.asarray(opga, float)
    d = sga - opga                              # selisih per-seed (langkah kunci)
    n = d.size

    sw_p = stats.shapiro(d).pvalue             # Langkah 5
    normal = sw_p >= 0.05                       # Langkah 6

    if normal:                                  # Langkah 7 -> paired t
        t_stat, p_raw = stats.ttest_rel(sga, opga)   # Langkah 8, 10
        test, stat, df = "paired t", f"t={t_stat:.2f}", n - 1
        es_name, es = "dz", d.mean() / d.std(ddof=1)  # Cohen's dz (Langkah 13)
    else:                                       # Langkah 7 -> Wilcoxon
        w_stat, p_raw = stats.wilcoxon(sga, opga)     # Langkah 8, 10
        test, stat, df = "Wilcoxon", f"W={w_stat:.0f}", None
        es_name, es = "r", rank_biserial(d)          # rank-biserial (Langkah 13)

    return dict(
        mean_sga=sga.mean(), mean_opga=opga.mean(),          # Langkah 1, 2
        dbar=d.mean(), sd=d.std(ddof=1),                    # Langkah 3, 4
        sw_p=sw_p, normal=normal, test=test,                # Langkah 5, 6, 7
        stat=stat, df=df, p=p_raw,                          # Langkah 8, 9, 10
        es_name=es_name, es=es,                             # Langkah 13
        pct=(sga.mean() - opga.mean()) / sga.mean() * 100,   # Langkah 14 (%reduksi)
    )


def holm_bonferroni(pvals, alpha=0.05):
    """Koreksi step-down Holm. Mengembalikan ambang & lolos/tidak
    untuk setiap uji, mengikuti urutan p menaik: alpha/(m-k+1)."""
    p = np.asarray(pvals, float)
    m = p.size
    order = np.argsort(p)                       # peringkat p menaik
    thr = np.empty(m)
    passed = np.zeros(m, bool)
    still = True
    for k, idx in enumerate(order):             # k = 0..m-1
        thr[idx] = alpha / (m - k)              # = alpha/(m-k+1) dg k 1-indeks
        if still and p[idx] < thr[idx]:
            passed[idx] = True
        else:
            still = False                       # step-down berhenti
    return thr, passed


def tost(a, b, sesoi):
    """Two One-Sided Tests: setara bila selisih berada di dalam +/-sesoi."""
    d = np.asarray(a, float) - np.asarray(b, float)
    n = d.size
    mean, se, df = d.mean(), d.std(ddof=1) / np.sqrt(n), n - 1
    p_lower = stats.t.sf((mean + sesoi) / se, df)   # H0: diff <= -sesoi
    p_upper = stats.t.cdf((mean - sesoi) / se, df)  # H0: diff >= +sesoi
    return max(p_lower, p_upper), mean, sesoi


# -----------------------------------------------------------------------------
# 3) EKSEKUSI
# -----------------------------------------------------------------------------
def fmt_p(p):
    return f"{p:.1e}".replace("e", "\u00d710^") if p < 1e-3 else f"{p:.4f}"

CORE = [
    ("peakUsedMB",        "Peak Heap"),
    ("finalRetainedMB",   "Final Retained"),
    ("allocRateMBs",      "Allocation Rate"),
    ("heapGrowthSlopeKBs", "Heap Growth Slope"),
]
ALL_METRICS = CORE + [
    ("allocCount", "Allocation Count"), ("allocBytesEstMB", "Allocation Bytes Est."),
    ("droppedFrames", "Dropped Frames"), ("maxFrameMs", "Max Frame Time"),
    ("runtimeMs", "Runtime"), ("fitness", "Final Fitness Score"),
]


def descriptive_table(name, d):
    print(f"\n### Statistik deskriptif — {name} (n=30)  [Tabel V-2/3/4]")
    print(f"{'Metrik':<22}{'Mean':>10}{'SD':>9}{'Median':>10}{'Min':>10}{'Max':>10}{'CI95':>9}")
    for key, lab in ALL_METRICS:
        if key not in d:
            continue
        s = describe(d[key])
        print(f"{lab:<22}{s['mean']:>10.3f}{s['sd']:>9.3f}{s['median']:>10.3f}"
              f"{s['min']:>10.3f}{s['max']:>10.3f}{s['ci95']:>9.3f}")


def step_table(title, sga, opga):
    """Cetak 16 langkah (Tabel V-5a / V-6a) untuk 4 metrik inti."""
    res = {lab: paired_compare(sga[key], opga[key]) for key, lab in CORE}
    labs = [lab for _, lab in CORE]

    # Holm di antara 4 metrik inti (Langkah 11-12)
    pvals = [res[l]["p"] for l in labs]
    thr, passed = holm_bonferroni(pvals)
    for l, t_, ok in zip(labs, thr, passed):
        res[l]["holm_thr"], res[l]["holm_pass"] = t_, ok

    SESOI = 10.0   # noise floor praktis 5-10%  (Langkah 15)

    rows = [
        ("1. Rerata SGA",                lambda r: f"{r['mean_sga']:.2f}"),
        ("2. Rerata OPGA",                lambda r: f"{r['mean_opga']:.2f}"),
        ("3. Selisih rerata (d-bar)",    lambda r: f"{r['dbar']:.2f}"),
        ("4. Simpangan baku selisih",    lambda r: f"{r['sd']:.2f}"),
        ("5. Shapiro-Wilk (p)",          lambda r: f"{r['sw_p']:.3f}"),
        ("6. Normal? (p>=0.05)",         lambda r: "Ya" if r['normal'] else "Tidak"),
        ("7. Uji terpilih",              lambda r: r['test']),
        ("8. Statistik uji",             lambda r: r['stat']),
        ("9. df",                        lambda r: str(r['df']) if r['df'] else "-"),
        ("10. nilai-p mentah",           lambda r: fmt_p(r['p'])),
        ("11. Ambang Holm",              lambda r: f"{r['holm_thr']:.4f}"),
        ("12. p<ambang? (statistik)",    lambda r: "Ya" if r['holm_pass'] else "Tidak"),
        ("13. Ukuran efek",              lambda r: f"{r['es_name']}={r['es']:.2f}"),
        ("14. %Reduksi",                 lambda r: f"{r['pct']:.1f}%"),
        ("15. >SESOI 5-10%? (praktis)",  lambda r: "Ya" if abs(r['pct']) > SESOI else "Tidak"),
        ("16. Keputusan akhir",
            lambda r: "Tolak H0" if (r['holm_pass'] and abs(r['pct']) > SESOI) else "Terima H0"),
    ]

    print(f"\n### {title}  [Tabel V-5a / V-6a]")
    print(f"{'Langkah / Besaran':<30}" + "".join(f"{l:>17}" for l in labs))
    for label, fn in rows:
        print(f"{label:<30}" + "".join(f"{fn(res[l]):>17}" for l in labs))


def summary_table(title, sga, opga):
    """Tabel ringkas V-5 / V-6."""
    print(f"\n### {title}  [Tabel V-5 / V-6]")
    print(f"{'Metrik':<20}{'Uji':>12}{'Reduksi':>10}{'nilai-p':>12}{'Uk.efek':>12}{'Keputusan':>12}")
    res = {lab: paired_compare(sga[key], opga[key]) for key, lab in CORE}
    thr, passed = holm_bonferroni([res[l]["p"] for _, l in [(0, l) for l in res]])
    for (key, lab), ok in zip(CORE, passed):
        r = res[lab]
        dec = "Tolak H0" if (ok and abs(r['pct']) > 10) else "Terima H0"
        print(f"{lab:<20}{r['test']:>12}{r['pct']:>9.1f}%{fmt_p(r['p']):>12}"
              f"{r['es_name']+'='+format(r['es'],'.2f'):>12}{dec:>12}")


if __name__ == "__main__":
    SGA = load_log("sga_v1_log.txt")
    SH  = load_log("opga_v1_log.txt")       # shrink
    NS  = load_log("opga_ns_v1_log.txt")    # no-shrink

    print("=" * 88)
    print("STATISTIK DESKRIPTIF")
    print("=" * 88)
    descriptive_table("SGA", SGA)
    descriptive_table("OPGA (shrink)", SH)
    descriptive_table("OPGA (no-shrink)", NS)

    print("\n" + "=" * 88)
    print("UJI SIGNIFIKANSI BERPASANGAN")
    print("=" * 88)
    summary_table("SGA vs OPGA (no-shrink)", SGA, NS)
    summary_table("SGA vs OPGA (shrink)",    SGA, SH)

    print("\n" + "=" * 88)
    print("PENELUSURAN LANGKAH DEMI LANGKAH")
    print("=" * 88)
    step_table("SGA vs OPGA (no-shrink), n=30", SGA, NS)
    step_table("SGA vs OPGA (shrink), n=30",    SGA, SH)

    print("\n" + "=" * 88)
    print("UJI KESETARAAN FITNESS (TOST)")
    print("=" * 88)
    sesoi = 0.10 * SGA["fitness"].mean()       # SESOI = 10% rerata fitness SGA
    for name, opga in [("OPGA no-shrink", NS), ("OPGA shrink", SH)]:
        diff = np.abs(SGA["fitness"] - opga["fitness"]).max()
        if diff < 1e-9:
            print(f"SGA vs {name:<14}: identik pada seluruh seed (|selisih|max={diff:.1e}) -> setara sempurna")
        else:
            p, m, eps = tost(opga["fitness"], SGA["fitness"], sesoi)
            verdict = "SETARA" if p < 0.05 else "TIDAK setara (di luar SESOI)"
            print(f"SGA vs {name:<14}: selisih rerata={m:+.3f}  SESOI=±{eps:.3f}  TOST p={p:.3f} -> {verdict}")