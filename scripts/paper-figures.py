"""Figures 2-6 of the paper, written as SVG to paper/figures/.

    python scripts/paper-figures.py

Figure 2 (chat cost against accuracy), Figure 3 (SWE-EVO summary), Figure 4 (SWE-EVO
cost by component) and Figure 5 (compaction on SWE-EVO) use the numbers in the paper's
tables, copied below with their source.
Figure 6 (context per call) uses the per-call token usage of one release, read from
the session logs under results/<arm>/work/ when present (they are not committed),
otherwise from paper/figures/context-per-call.csv, which this script writes.
"""
import csv, glob, json, os
import matplotlib
matplotlib.use("svg")
import matplotlib.pyplot as plt
from matplotlib.ticker import FuncFormatter, NullFormatter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "paper", "figures")
DATA = OUT  # not figures/data: data/ is gitignored

# Reference categorical palette (validated: CVD all-pairs dE >= 12.6, normal >= 23.0),
# plus neutral inks matching Figure 1.
BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"
GREY = "#8a8f98"
INK, INK2, GRID, AXIS = "#1f2937", "#4b5563", "#e7e7e7", "#c2c2c2"

plt.rcParams.update({
    "svg.fonttype": "none",            # keep text as text
    "svg.hashsalt": "paper-figures",   # stable ids, so reruns give identical files
    "font.family": ["Arial", "Helvetica", "DejaVu Sans"],
    "font.size": 9,
    "text.color": INK, "axes.labelcolor": INK2,
    "axes.edgecolor": AXIS, "axes.linewidth": 0.8,
    "xtick.color": INK2, "ytick.color": INK2,
    "xtick.major.size": 3, "ytick.major.size": 3,
    "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.6,
    "axes.axisbelow": True,
    "legend.frameon": False,
})


def save(fig, name):
    path = os.path.join(OUT, name)
    fig.savefig(path, format="svg", bbox_inches="tight", pad_inches=0.06,
                metadata={"Date": None, "Creator": None})
    plt.close(fig)
    print("wrote", os.path.relpath(path, ROOT))


# --------------------------------------------------------------------------
# Figure 2: chat, cost per run against accuracy (Tables 1 and 2; 211 questions)
# (label, cost per run in USD, [correct per run], kind, label placement)
# --------------------------------------------------------------------------
N = 211
CHAT = {
    "GPT-6 Luna": [
        ("Full context", 2.87, [187], "full", (-8, 0, "right")),
        ("Rolling summary", 6.73, [186], "base", (0, -12, "center")),
        ("Compaction + memory", 3.24, [191], "base", (0, 10, "center")),
        ("pi compaction", 2.99, [62], "base", None),
        ("Half window", 0.47, [187, 182], "off", (-6, 12, "right")),
        ("Offload", 0.66, [190, 184], "off", (5, 15, "left")),
        ("Double window", 1.10, [183, 184], "off", (0, -12, "center")),
        ("Near-zero window", 0.29, [185, 183], "off", (2, -22, "center")),
    ],
    "GPT-6.2 Sol": [
        ("Full context", 57.25, [190], "full", (-8, -3, "right")),
        ("Rolling summary", 16.16, [180], "base", (0, -14, "center")),
        ("Offload", 12.22, [195, 194], "off", (0, 9, "center")),
    ],
    "Claude Haiku 5.5": [
        ("Full context", 22.70, [194], "full", (-8, 4, "right")),
        ("Rolling summary", 7.05, [184], "base", (0, -14, "center")),
        ("Offload", 1.04, [190, 191], "off", (0, 9, "center")),
    ],
}
COLOR = {"full": ORANGE, "off": BLUE, "base": GREY}
YLO, YHI = 82, 95


def money(x, _=None):
    return f"${x:g}" if x >= 1 else f"${x:.2f}".rstrip("0")


def fig_chat():
    fig, axes = plt.subplots(1, 3, figsize=(7.2, 3.0), sharey=True,
                             gridspec_kw={"width_ratios": [2.0, 1, 1], "wspace": 0.08})
    xr = {"GPT-6 Luna": (0.08, 14), "GPT-6.2 Sol": (8, 90), "Claude Haiku 5.5": (0.6, 40)}
    for ax, (model, arms) in zip(axes, CHAT.items()):
        ax.set_xscale("log")
        ax.set_xlim(*xr[model])
        ax.set_ylim(YLO, YHI)
        ax.set_title(model, fontsize=10, fontweight="bold", color=INK, loc="left", pad=6)
        for label, cost, runs, kind, place in arms:
            acc = [100 * r / N for r in runs]
            mean = sum(acc) / len(acc)
            c = COLOR[kind]
            if mean < YLO:  # off the scale: mark at the floor with its value
                ax.annotate("", xy=(cost, YLO + 0.05), xytext=(cost, YLO + 1.6),
                            arrowprops=dict(arrowstyle="-|>", color=c, lw=1.2))
                ax.text(cost * 1.08, YLO + 0.5, f"{label}\n{mean:.1f}% (off scale)",
                        fontsize=8, color=INK2, va="bottom", ha="left")
                continue
            if len(acc) > 1:
                ax.plot([cost, cost], [min(acc), max(acc)], color=c, lw=2,
                        solid_capstyle="round", zorder=2)
            ax.scatter([cost], [mean], s=42, color=c, edgecolor="white", linewidth=1.2, zorder=3)
            dx, dy, ha = place
            ax.annotate(label, (cost, mean), xytext=(dx, dy), textcoords="offset points",
                        fontsize=8, color=INK, ha=ha, va="center")
        lo, hi = xr[model]
        ax.set_xticks([t for t in (0.1, 0.3, 1, 3, 10, 30) if lo <= t <= hi])
        ax.xaxis.set_major_formatter(FuncFormatter(money))
        ax.xaxis.set_minor_formatter(NullFormatter())
        ax.grid(axis="x", which="minor", color=GRID, linewidth=0.4)
    axes[0].set_ylabel("Accuracy (% of 211 questions)")
    axes[0].yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:g}%"))
    axes[1].set_xlabel("Cost per run, 211 questions (log scale)")
    # legend for the colour roles, above the panels
    handles = [plt.Line2D([], [], marker="o", ls="", color=COLOR[k], markeredgecolor="white",
                          markersize=7, label=l)
               for k, l in (("off", "Offload"), ("full", "Full context"), ("base", "Other baselines"))]
    handles.append(plt.Line2D([], [], color=INK2, lw=2, label="range over two runs"))
    fig.legend(handles=handles, loc="upper right", ncol=4, fontsize=8,
               bbox_to_anchor=(0.995, 1.06), handletextpad=0.3, columnspacing=1.4)
    save(fig, "chat-cost-accuracy.svg")


# --------------------------------------------------------------------------
# Figure 3: SWE-EVO cost by component, as billed (Table C.1, millions of tokens)
# Luna prices per million: uncached input $0.10, output $0.50, cache read $0.01, cache write $0.125
# --------------------------------------------------------------------------
TOKENS = [  # label, uncached input, output, cache read, cache write
    ("Full context, round 1", 0.01, 0.82, 207.61, 3.09),
    ("Full context, round 2", 0.01, 0.87, 220.21, 3.27),
    ("Offload olplus, round 1", 0.01, 0.73, 123.17, 4.40),
    ("Offload olplus, round 2", 0.01, 0.83, 143.94, 4.83),
    ("Naive offload", 0.02, 1.45, 186.75, 19.21),
    ("pi compaction (32k)", 0.01, 0.71, 33.67, 6.26),
    ("Compaction + memory (32k)", 0.02, 3.70, 93.48, 28.50),
    ("Compaction + memory (64k, task kept)", 0.01, 1.34, 157.14, 11.56),
    ("Compaction + memory (85k, task kept)", 0.01, 0.82, 138.37, 4.93),
]


def fig_cost():
    rows = []
    for label, unc, out, cr, cw in TOKENS:
        rows.append((label, cr * 0.01, cw * 0.125, out * 0.50 + unc * 0.10))
    fig, ax = plt.subplots(figsize=(7.2, 3.4))
    ax.grid(axis="y", visible=False)
    gap = 0.012  # surface gap between segments, in dollars
    parts = [("Cache reads", BLUE), ("Cache writes", ORANGE), ("Output (incl. summaries)", AQUA)]
    for i, (label, *vals) in enumerate(rows):
        y = len(rows) - 1 - i
        left = 0.0
        for (name, c), v in zip(parts, vals):
            ax.barh(y, max(v - gap, 0.001), left=left, height=0.62, color=c,
                    label=name if i == 0 else None)
            left += v
        ax.text(left + 0.06, y, f"${left:.2f}", va="center", fontsize=8, color=INK)
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([r[0] for r in reversed(rows)])
    ax.tick_params(axis="y", length=0)
    ax.set_xlim(0, 7)
    ax.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f"${v:g}"))
    ax.set_xlabel("Billed cost, 26 SWE-EVO releases (GPT-6 Luna)")
    ax.legend(loc="lower left", bbox_to_anchor=(0, 1.0), fontsize=8, ncol=3,
              handlelength=1.2, columnspacing=1.6)
    for lab in ax.get_yticklabels():
        if lab.get_text().startswith("Offload olplus"):
            lab.set_fontweight("bold")
    save(fig, "swe-cost-breakdown.svg")


# --------------------------------------------------------------------------
# Figure 4: context per call and running cost, one release, full context vs olplus
# --------------------------------------------------------------------------
RELEASE = "dask__dask_2023.3.2_2023.4.0"
ARMS = [("swe-evo-full", "Full context", ORANGE), ("swe-evo-olplus", "Offload olplus", BLUE)]
CSV = os.path.join(DATA, "context-per-call.csv")


def per_call():
    """{arm: [(input, cacheRead, cacheWrite, output), ...]} in call order."""
    have = all(glob.glob(os.path.join(ROOT, "results", a, "work", RELEASE, "sessions", "*.jsonl"))
               for a, _, _ in ARMS)
    if not have:
        out = {}
        with open(CSV, newline="") as f:
            for r in csv.DictReader(f):
                out.setdefault(r["arm"], []).append(
                    tuple(int(r[k]) for k in ("input", "cacheRead", "cacheWrite", "output")))
        return out
    out = {}
    for arm, _, _ in ARMS:
        calls = []
        for p in sorted(glob.glob(os.path.join(ROOT, "results", arm, "work", RELEASE, "sessions", "*.jsonl"))):
            for line in open(p, encoding="utf-8"):
                m = json.loads(line).get("message")
                if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("usage"), dict):
                    u = m["usage"]
                    calls.append((u.get("input", 0), u.get("cacheRead", 0), u.get("cacheWrite", 0), u.get("output", 0)))
        out[arm] = calls
    os.makedirs(DATA, exist_ok=True)
    with open(CSV, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["release", "arm", "call", "input", "cacheRead", "cacheWrite", "output"])
        for arm, calls in out.items():
            for i, c in enumerate(calls, 1):
                w.writerow([RELEASE, arm, i, *c])
    print("wrote", os.path.relpath(CSV, ROOT))
    return out


def fig_context():
    data = per_call()
    fig, (top, bot) = plt.subplots(2, 1, figsize=(7.2, 4.0), sharex=True,
                                   gridspec_kw={"height_ratios": [1.5, 1], "hspace": 0.12})
    for arm, label, c in ARMS:
        calls = data[arm]
        xs = range(1, len(calls) + 1)
        ctx = [(i + r + w) / 1000 for i, r, w, _ in calls]
        run, tot = [], 0.0
        for i, r, w, o in calls:
            tot += (i * 0.10 + r * 0.01 + w * 0.125 + o * 0.50) / 1e6
            run.append(tot)
        top.plot(xs, ctx, color=c, lw=1.4)
        bot.plot(xs, run, color=c, lw=2)
        top.text(len(calls) + 3, ctx[-1], label, color=INK, fontsize=8, va="center")
        bot.text(len(calls) + 3, run[-1], f"{label}  ${run[-1]:.2f}", color=INK, fontsize=8, va="center")
    top.text(62, 18, "Each cut drops the oldest turns until the messages fit in 128,000 characters (42–51k tokens here)",
             fontsize=8, color=INK2, va="center")
    top.set_ylabel("Tokens in context (k)")
    top.set_ylim(0, None)
    bot.set_ylabel("Running cost")
    bot.yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"${v:.2f}"))
    bot.set_ylim(0, None)
    bot.set_xlabel("Model call")
    n = max(len(v) for v in data.values())
    top.set_xlim(0, n * 1.0 + 2)
    for ax in (top, bot):
        ax.set_xmargin(0)
    top.set_title("SWE-EVO, dask 2023.3.2 → 2023.4.0, round 1 (full context passes 13 of 61 tests, olplus 12)",
                  fontsize=10, color=INK, loc="left", pad=6)
    save(fig, "context-per-call.svg")


# --------------------------------------------------------------------------
# Figure 3: SWE-EVO summary. (a) cost against mean Fix Rate, Group A (Table 3, B.5);
# (b) olplus minus full context per release, rounds averaged (Table 5)
# --------------------------------------------------------------------------
SWE = [  # label, kind, [(cost, mean Fix Rate %) per round], label offset (dx, dy, ha)
    ("Full context", "full", [(2.87, 24.01), (3.05, 21.93)], (9, 0, "left")),
    ("olplus", "off", [(2.15, 25.14), (2.46, 22.62)], (-9, 0, "right")),
    ("Naive offload", "base", [(5.00, 21.91)], (0, -11, "center")),
    ("pi compaction\n32k", "base", [(1.48, 23.20)], (0, 15, "center")),
    ("Comp. + memory 32k", "base", [(6.35, 22.25)], (4, 10, "right")),
    ("Comp. + memory 64k", "base", [(3.69, 26.08)], (0, 10, "center")),
    ("Comp. + memory 85k", "base", [(2.41, 24.39)], (6, 9, "left")),
]
DIFFS = [  # label, mean, 95% bootstrap interval, largest loss allowed (one-sided 95%, t)
    ("Share of target tests passed,\nGroup B (20 releases)", 2.3, (-6.2, 14.6), 7.4),
    ("Share of target tests passed,\nB + C (35 releases)", 6.2, (-2.0, 15.6), 1.5),
    ("Fix Rate,\nGroup B (20 releases)", 1.7, (-7.7, 14.5), 8.4),
    ("Fix Rate,\nB + C (35 releases)", 3.1, (-7.6, 13.9), 6.3),
]


def fig_swe_summary():
    fig, (a, b) = plt.subplots(1, 2, figsize=(7.2, 3.1),
                               gridspec_kw={"width_ratios": [1.15, 1], "wspace": 0.9})
    for label, kind, pts, (dx, dy, ha) in SWE:
        c = COLOR[kind]
        xs, ys = zip(*pts)
        if len(pts) > 1:
            a.plot(xs, ys, color=c, lw=1.2, alpha=0.6, zorder=2)
            for i, (x, y) in enumerate(pts, 1):
                a.annotate(f"r{i}", (x, y), xytext=(0, 7 if i == 1 else -8), textcoords="offset points",
                           fontsize=7, color=INK2, ha="center", va="center")
        a.scatter(xs, ys, s=38, color=c, edgecolor="white", linewidth=1.2, zorder=3)
        mx, my = pts[0]  # label the round-1 point
        a.annotate(label, (mx, my), xytext=(dx, dy), textcoords="offset points",
                   fontsize=8, color=INK, ha=ha, va="center", fontweight="bold" if kind != "base" else None)
    a.set_xlim(0, 7)
    a.set_ylim(20, 27.5)
    a.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f"${v:g}"))
    a.yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:g}%"))
    a.set_xlabel("Cost, 26 releases (Group A)")
    a.set_ylabel("Mean Fix Rate, 26 releases")
    a.set_title("a. Cost and accuracy, every arm", fontsize=10, fontweight="bold", color=INK, loc="left", pad=6)

    b.grid(axis="y", visible=False)
    n = len(DIFFS)
    for i, (label, m, (lo, hi), loss) in enumerate(DIFFS):
        y = n - 1 - i
        b.plot([lo, hi], [y, y], color=BLUE, lw=2, solid_capstyle="round", zorder=2)
        b.scatter([m], [y], s=38, color=BLUE, edgecolor="white", linewidth=1.2, zorder=3)
        b.annotate(f"loss > {loss:g}\nruled out", (hi, y), xytext=(5, 0), textcoords="offset points",
                   fontsize=7.5, color=INK2, ha="left", va="center")
    b.axvline(0, color=INK2, lw=0.9, zorder=1)
    b.set_yticks(range(n))
    b.set_yticklabels([d[0] for d in reversed(DIFFS)], fontsize=8)
    b.tick_params(axis="y", length=0)
    b.set_ylim(-0.6, n - 0.3)
    b.set_xlim(-12, 27)
    b.set_xticks([-10, 0, 10])
    b.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:+g}" if v else "0"))
    b.set_xlabel("olplus minus full context (points)")
    b.set_title("b. olplus against full context", fontsize=10, fontweight="bold", color=INK, loc="left", pad=6)
    handles = [plt.Line2D([], [], marker="o", ls="", color=COLOR[k], markeredgecolor="white", markersize=7, label=l)
               for k, l in (("off", "Offload, olplus"), ("full", "Full context"), ("base", "Other arms"))]
    handles.append(plt.Line2D([], [], color=INK2, lw=1.2, label="two rounds (r1, r2)"))
    fig.legend(handles=handles, loc="upper left", ncol=4, fontsize=8, bbox_to_anchor=(0.0, 1.1),
               handletextpad=0.3, columnspacing=1.4)
    save(fig, "swe-summary.svg")


# --------------------------------------------------------------------------
# Figure 5: compaction on SWE-EVO. Tuning-set score (B.3) and Group A cost (Table 3)
# --------------------------------------------------------------------------
COMP = [  # label, kind, tests passed on the six tuning releases (507), cost on Group A, note
    ("Full context, round 1", "full", 60, 2.87, ""),
    ("Full context, round 2", "full", 48, 3.05, ""),
    ("olplus, round 1", "off", 46, 2.15, ""),
    ("olplus, round 2", "off", 49, 2.46, ""),
    ("pi compaction 32k", "base", 1, 1.48, "(lost the task)"),
    ("Comp. + memory 32k", "base", 28, 6.35, "(compaction loop)"),
    ("Comp. + memory 64k, task kept", "base", 54, 3.69, ""),
    ("Comp. + memory 85k, task kept", "base", 47, 2.41, ""),
]


def fig_compaction():
    fig, (a, b) = plt.subplots(1, 2, figsize=(7.2, 2.9), sharey=True,
                               gridspec_kw={"width_ratios": [1, 1], "wspace": 0.08})
    n = len(COMP)
    for i, (label, kind, passed, cost, note) in enumerate(COMP):
        y = n - 1 - i
        c = COLOR[kind]
        a.barh(y, max(passed, 0.4), height=0.62, color=c)
        a.text(passed + 1.2, y, f"{passed}" + (f"  {note}" if note else ""), va="center", fontsize=8, color=INK)
        b.barh(y, cost, height=0.62, color=c)
        b.text(cost + 0.08, y, f"${cost:.2f}", va="center", fontsize=8, color=INK)
    for ax in (a, b):
        ax.grid(axis="y", visible=False)
        ax.tick_params(axis="y", length=0)
    a.set_yticks(range(n))
    a.set_yticklabels([r[0] for r in reversed(COMP)])
    for lab in a.get_yticklabels():
        if lab.get_text().startswith("olplus"):
            lab.set_fontweight("bold")
    a.set_xlim(0, 80)
    a.set_xlabel("Target tests passed, six tuning releases (507 tests)")
    b.set_xlim(0, 7.5)
    b.xaxis.set_major_formatter(FuncFormatter(lambda v, _: f"${v:g}"))
    b.set_xlabel("Cost, 26 releases (Group A)")
    a.set_title("a. Accuracy where the task is longest", fontsize=10, fontweight="bold", color=INK, loc="left", pad=6)
    b.set_title("b. Cost", fontsize=10, fontweight="bold", color=INK, loc="left", pad=6)
    save(fig, "swe-compaction.svg")


if __name__ == "__main__":
    fig_chat()
    fig_cost()
    fig_context()
    fig_swe_summary()
    fig_compaction()
