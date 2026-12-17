"""Context sizes quoted in the paper, in billed tokens, from the per-call usage in the session logs.

    python scripts/paper-sizes.py            (needs results/<run>/work/, which is not committed)

Every size is the provider's billed prompt for a model call: input + cache read + cache write. The harness's
own thresholds are in characters (pi's estimate, characters / 4, over the messages); this script reports what
they produced. Writes paper/sizes.json and prints a summary.

Chat: offload cuts while the history is replayed, which makes no model calls, so the first billed call of a
question shows the window the model had when the question arrived. Coding: a cut is a call whose prompt is
under 80% of the previous call's.
"""
import glob, json, os, statistics as st

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
R = os.path.join(ROOT, "results")


def session_calls(path, event=None):
    """Billed prompt per model call, from a session file, or from a trajectory (event='message_end')."""
    out = []
    for line in open(path, encoding="utf-8"):
        o = json.loads(line)
        if event and o.get("type") != event:
            continue
        m = o.get("message")
        if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("usage"), dict):
            u = m["usage"]
            t = u.get("input", 0) + u.get("cacheRead", 0) + u.get("cacheWrite", 0)
            if t:
                out.append(t)
    return out


def groups(*runs):
    """[(group id, [billed prompt per call])] over the runs' work dirs; a later run (a refill) replaces a group."""
    g = {}
    for run in runs:
        for d in sorted(glob.glob(os.path.join(R, run, "work", "*", ""))):
            calls = []
            for f in sorted(glob.glob(os.path.join(d, "sessions", "*.jsonl"))):
                calls += session_calls(f)
            if not calls and os.path.exists(os.path.join(d, "trajectory.jsonl")):  # runs without a session copy
                calls = session_calls(os.path.join(d, "trajectory.jsonl"), "message_end")
            if calls:
                g[os.path.basename(os.path.normpath(d))] = calls
    return list(g.items())


def summ(xs):
    xs = sorted(xs)
    n = len(xs)
    if not n:
        return None
    return {"n": n, "min": xs[0], "p5": xs[int(0.05 * n)], "median": st.median(xs),
            "p95": xs[min(n - 1, int(0.95 * n))], "max": xs[-1]}


def chat(*runs):
    g = groups(*runs)
    return {"question": summ([c[0] for _, c in g]), "any_call": summ([max(c) for _, c in g])}


def coding(*runs):
    before, after, peak = [], [], []
    for _, c in groups(*runs):
        peak.append(max(c))
        for i in range(1, len(c)):
            if c[i] < 0.8 * c[i - 1]:
                before.append(c[i - 1])
                after.append(c[i])
    return {"cuts": len(before), "before_cut": summ(before), "after_cut": summ(after), "peak": summ(peak),
            "all_calls": None}


def all_calls(*runs):
    return summ([x for _, c in groups(*runs) for x in c])


S = {}
# --- continuous LongMemEval-S dev (211 questions) ---
S["chat_luna_full"] = chat("lmec-s-full-r1")                     # = the history, as the model is billed for it
S["chat_luna_compact32"] = chat("lmec-s-compact32-r1")
S["chat_luna_compact32mem"] = chat("lmec-s-compact32-mem-r1")
S["chat_luna_roll32"] = chat("lmec-s-roll32-r1")
for w in ("16", "32", "64"):
    for r in ("r1", "r2"):
        S[f"chat_luna_off{w}_{r}"] = chat(f"lmec-s-off{w}-{r}")
S["chat_luna_off0_r1"] = chat("lmec-s-off0-r1", "lmec-s-off0-r1-fill")
S["chat_luna_off0_r2"] = chat("lmec-s-off0-r2", "lmec-s-off0-r2-fill")
S["chat_sol_full"] = chat("lmec-s-sol-full-r1")
S["chat_sol_roll32"] = chat("lmec-s-sol-roll32-r1")
S["chat_sol_off32_r1"] = chat("lmec-s-sol-off32-r1")
S["chat_haiku_full"] = chat("lmec-s-haiku-full-r1")
S["chat_haiku_roll32"] = chat("lmec-s-haiku-roll32-r1")
S["chat_haiku_off32_r1"] = chat("lmec-s-haiku-off32-r1")
S["chat_m_luna_off32cue_r1"] = chat("lmec-m-off32hint-r1")
S["chat_m_sol_off32cue_r1"] = chat("lmec-m-sol-off32hint-r1")
# --- SWE-EVO (26 releases) ---
for arm in ("full", "full-r2", "olplus", "olplus-r2", "off32", "compact32", "compact32mem", "compact64mem", "compact85mem"):
    if os.path.isdir(os.path.join(R, f"swe-evo-{arm}", "work")):
        S[f"evo_{arm}"] = coding(f"swe-evo-{arm}")
        S[f"evo_{arm}"]["all_calls"] = all_calls(f"swe-evo-{arm}")
# --- SWE-bench Verified hard 30, and the 8k pilot ---
for arm in ("full", "off32", "compact32"):
    S[f"hard_{arm}"] = coding(f"swe-hard-{arm}")
    S[f"hard_{arm}"]["all_calls"] = all_calls(f"swe-hard-{arm}")
S["pilot_off8"] = coding("swe-pilot-off8")

json.dump(S, open(os.path.join(ROOT, "paper", "sizes.json"), "w"), indent=1)


def k(x):
    return f"{x / 1000:.1f}k"


for name, v in S.items():
    parts = []
    for key, s in v.items():
        if isinstance(s, dict) and s:
            parts.append(f"{key} {k(s['median'])} [{k(s['min'])}-{k(s['max'])}; p5-95 {k(s['p5'])}-{k(s['p95'])}] n={s['n']}")
        elif key == "cuts":
            parts.append(f"cuts {s}")
    print(f"{name}: " + " | ".join(parts))
