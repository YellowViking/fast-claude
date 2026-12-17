"""Compare Claude Opus 5.5 and Claude Fable 5.2: raw output speed (standard vs fast) and
thinking effort (fast mode). Raw Messages API, streaming, straight to api.anthropic.com.

Part A (speed): each model x speed writes ~1,500 tokens at low effort, RUNS times.
Part B (effort): each model in fast mode solves 3 counting problems at each effort level;
  records thinking tokens, time, tokens/second, cost and correctness (truth computed here).
No new effort run starts once BUDGET is spent (runs already in flight can overrun it).
Usage: ANTHROPIC_API_KEY=... python3 -I bench-models.py [budget_usd=14] [runs=3]
"""
import json, os, re, sys, threading, time, urllib.error, urllib.request
from itertools import permutations, product

KEY = os.environ["ANTHROPIC_API_KEY"]
BUDGET = float(sys.argv[1]) if len(sys.argv) > 1 else 14.0
RUNS = int(sys.argv[2]) if len(sys.argv) > 2 else 3
MODELS = ["claude-opus-5-5", "claude-fable-5-2"]
# USD per million tokens (input, output)
PRICE = {("claude-opus-5-5", "standard"): (4, 20), ("claude-opus-5-5", "fast"): (8, 40),
         ("claude-fable-5-2", "standard"): (8, 40), ("claude-fable-5-2", "fast"): (16, 80)}
EFFORTS = ["low", "medium", "high", "xhigh"]
MAX_TOKENS = 48000
OUT = os.path.expanduser("~/.local/share/fast-mode/bench-models-results.json")
WRITE = ["Write a detailed 700-word explainer on how glaciers carve U-shaped valleys.",
         "Write a detailed 700-word explainer on how night trains are scheduled across borders.",
         "Write a detailed 700-word explainer on how volcanic islands form and erode."]


def digit_sum(n):
    return sum(map(int, str(n)))


PROBLEMS = [
    ("strings", "How many strings of length 10 over the alphabet {0, 1, 2} have no two adjacent "
                "characters equal and do not contain 012 as a substring (three consecutive characters)?",
     sum(1 for s in product("012", repeat=10)
         if all(s[i] != s[i + 1] for i in range(9)) and "012" not in "".join(s))),
    ("perms", "How many permutations (a1, ..., a9) of 1, 2, ..., 9 satisfy |a_i - a_(i+1)| >= 3 "
              "for every i from 1 to 8?",
     sum(1 for p in permutations(range(1, 10)) if all(abs(p[i] - p[i + 1]) >= 3 for i in range(8)))),
    ("digits", "How many integers n with 1 <= n <= 100000 satisfy S(n) = S(3n), where S(m) is the sum "
               "of the decimal digits of m?",
     sum(1 for n in range(1, 100001) if digit_sum(n) == digit_sum(3 * n))),
]

lock = threading.Lock()
state = {"spent": 0.0}
results = []


def call(model, speed, effort, prompt, max_tokens):
    body = {"model": model, "max_tokens": max_tokens, "stream": True,
            "output_config": {"effort": effort}, "messages": [{"role": "user", "content": prompt}]}
    if speed == "fast":
        body["speed"] = "fast"
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages", data=json.dumps(body).encode(),
        headers={"x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"})
    t0 = time.perf_counter()
    ttfb = t_text = None
    usage, text, stop = {}, [], None
    with urllib.request.urlopen(req, timeout=1200) as resp:
        for raw in resp:
            line = raw.decode().strip()
            if not line.startswith("data:"):
                continue
            ev = json.loads(line[5:])
            now = time.perf_counter() - t0
            if ttfb is None:
                ttfb = now
            kind = ev["type"]
            if kind == "message_start":
                usage.update(ev["message"]["usage"])
            elif kind == "content_block_delta" and ev["delta"].get("type") == "text_delta":
                if t_text is None:
                    t_text = now
                text.append(ev["delta"]["text"])
            elif kind == "message_delta":
                usage.update(ev.get("usage") or {})
                stop = (ev.get("delta") or {}).get("stop_reason") or stop
            elif kind == "error":
                raise RuntimeError(json.dumps(ev))
    total = time.perf_counter() - t0
    out = usage.get("output_tokens", 0)
    pin, pout = PRICE[(model, speed)]
    return {"model": model, "speed": speed, "served": usage.get("speed"), "effort": effort, "stop": stop,
            "ttfb": round(ttfb, 2), "first_text_s": round(t_text or total, 2), "total_s": round(total, 2),
            "out_tok": out, "think_tok": (usage.get("output_tokens_details") or {}).get("thinking_tokens"),
            "tok_s": round(out / (total - ttfb)) if total > ttfb else None,
            "cost": round((usage.get("input_tokens", 0) * pin + out * pout) / 1e6, 4),
            "text": "".join(text)}


def attempt(*args):
    for i in range(3):
        try:
            return call(*args)
        except urllib.error.HTTPError as e:
            msg = e.read().decode()[:200]
            if e.code not in (429, 529) or i == 2:
                return {"model": args[0], "speed": args[1], "effort": args[2], "error": f"HTTP {e.code}: {msg}"}
            time.sleep(float(e.headers.get("retry-after") or 15))
        except Exception as e:
            return {"model": args[0], "speed": args[1], "effort": args[2], "error": repr(e)[:200]}


def record(r, **extra):
    r.pop("text", None)
    r.update(extra)
    with lock:
        state["spent"] += r.get("cost", 0)
        results.append(r)
        print(json.dumps(r), flush=True)


def speed_worker(model, speed):
    for i in range(RUNS):
        record(attempt(model, speed, "low", WRITE[i % len(WRITE)], 1500), part="speed")


def effort_worker(model, name, prompt, truth):
    for effort in EFFORTS:
        with lock:
            if state["spent"] >= BUDGET:
                print(f"budget ${BUDGET} reached; skipping {model}/{name}/{effort}", flush=True)
                return
        r = attempt(model, "fast", effort, prompt + "\n\nEnd with a final line of the form ANSWER: <integer>.", MAX_TOKENS)
        ans = re.findall(r"ANSWER:\s*\**\s*(-?[\d,]+)", r.get("text", ""))
        answer = int(ans[-1].replace(",", "")) if ans else None
        record(r, part="effort", problem=name, truth=truth, answer=answer, correct=answer == truth)


threads = [threading.Thread(target=speed_worker, args=(m, s)) for m in MODELS for s in ("standard", "fast")]
start = time.perf_counter()
for t in threads: t.start()
for t in threads: t.join()
threads = [threading.Thread(target=effort_worker, args=(m, *p)) for m in MODELS for p in PROBLEMS]
for t in threads: t.start()
for t in threads: t.join()
wall = time.perf_counter() - start
json.dump(results, open(OUT, "w"), indent=1)

med = lambda xs: sorted(xs)[len(xs) // 2] if xs else None
print(f"\nwall {wall:.0f}s, spent ${state['spent']:.2f}; results in {OUT}")
print("\nA. raw speed (low effort, ~1,500 output tokens; medians)")
for m in MODELS:
    for s in ("standard", "fast"):
        rs = [r for r in results if r["part"] == "speed" and r["model"] == m and r["speed"] == s and "error" not in r]
        errs = [r["error"] for r in results if r["part"] == "speed" and r["model"] == m and r["speed"] == s and "error" in r]
        if rs:
            print(f"{m:17} {s:8} n={len(rs)} served={set(r['served'] for r in rs)} ttfb {med([r['ttfb'] for r in rs]):.2f}s  "
                  f"first text {med([r['first_text_s'] for r in rs]):.2f}s  tok/s {med([r['tok_s'] for r in rs])}  total {med([r['total_s'] for r in rs]):.1f}s")
        for e in errs: print(f"{m:17} {s:8} ERROR {e}")
print("\nB. effort, fast mode (per problem)")
print(f"{'model':17} {'problem':7} {'effort':6} {'think tok':>9} {'out tok':>8} {'total s':>8} {'tok/s':>6} {'cost $':>7}  ok")
names = [p[0] for p in PROBLEMS]
eff = [r for r in results if r["part"] == "effort"]
for r in sorted(eff, key=lambda r: (MODELS.index(r["model"]), names.index(r["problem"]), EFFORTS.index(r["effort"]))):
    if "error" in r:
        print(f"{r['model']:17} {r['problem']:7} {r['effort']:6} ERROR {r['error']}")
        continue
    ok = "yes" if r["correct"] else f"NO ({r['answer']}, stop={r['stop']})"
    print(f"{r['model']:17} {r['problem']:7} {r['effort']:6} {str(r['think_tok']):>9} {r['out_tok']:>8} {r['total_s']:>8} {r['tok_s']:>6} {r['cost']:>7}  {ok}")
print("\nB. per model and effort (sum over problems)")
for m in MODELS:
    for e in EFFORTS:
        rs = [r for r in eff if r["model"] == m and r["effort"] == e and "error" not in r]
        if rs:
            out = sum(r["out_tok"] for r in rs); secs = sum(r["total_s"] for r in rs)
            print(f"{m:17} {e:6} n={len(rs)} think tok {sum(r['think_tok'] or 0 for r in rs):>7}  out tok {out:>7}  time {secs:6.1f}s"
                  f"  tok/s {out / secs:4.0f}  cost ${sum(r['cost'] for r in rs):.3f}  correct {sum(r['correct'] for r in rs)}/{len(rs)}")
