"""Benchmark Claude Opus 5.5 fast mode across thinking-effort levels (raw Messages API, streaming).

For each problem x effort it records: time to first byte, time until the first visible answer
token (~ thinking time), total time, output and thinking tokens, output tokens/second, cost at
fast-mode prices, and whether the final answer matches ground truth computed in this script.
The problems run in parallel threads (one per problem, efforts in order low -> max), so wall
time is about the slowest problem's chain. No new run starts once the budget is spent.
Usage: python3 -I effort-bench.py [budget_usd=8] [set=basic|hard]
"""
import json, os, re, sys, threading, time, urllib.error, urllib.request
from itertools import permutations, product

KEY = os.environ["ANTHROPIC_API_KEY"]
BUDGET = float(sys.argv[1]) if len(sys.argv) > 1 else 8.0
SET = sys.argv[2] if len(sys.argv) > 2 else "basic"
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
PRICE_IN, PRICE_OUT = 8, 40  # Opus 5.5 fast mode, USD per million tokens
MAX_TOKENS = 48000
OUT = os.path.expanduser(f"~/.local/share/fast-mode/effort-bench-{SET}-results.json")


def subsets_divisible(n, m):
    counts = [1] + [0] * (m - 1)  # counts[r] = subsets so far with sum = r (mod m)
    for x in range(1, n + 1):
        counts = [counts[r] + counts[(r - x) % m] for r in range(m)]
    return counts[0]


def digit_sum(n):
    return sum(map(int, str(n)))


def basic_set():
    return [
        ("easy", "What is the remainder when 7^2026 + 3^2026 is divided by 1000?",
         (pow(7, 2026, 1000) + pow(3, 2026, 1000)) % 1000),
        ("medium", "How many integers from 1 to 10000 inclusive have digits that sum to 20?",
         sum(1 for k in range(1, 10001) if digit_sum(k) == 20)),
        ("hard", "How many subsets of {1, 2, ..., 30}, including the empty set, have a sum divisible by 7?",
         subsets_divisible(30, 7)),
    ]


def hard_set():  # counting problems that are easy to brute-force but error-prone to reason out
    return [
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


PROBLEMS = {"basic": basic_set, "hard": hard_set}[SET]()

lock = threading.Lock()
state = {"spent": 0.0}
results = []


def call(effort, prompt):
    body = {
        "model": "claude-opus-5-5", "max_tokens": MAX_TOKENS, "stream": True, "speed": "fast",
        "output_config": {"effort": effort},
        "messages": [{"role": "user", "content": prompt + "\n\nEnd with a final line of the form ANSWER: <integer>."}],
    }
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages", data=json.dumps(body).encode(),
        headers={"x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"})
    t0 = time.perf_counter()
    ttfb = t_text = None
    usage, text, stop = {}, [], None
    with urllib.request.urlopen(req, timeout=900) as resp:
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
    answers = re.findall(r"ANSWER:\s*\**\s*(-?[\d,]+)", "".join(text))
    out = usage.get("output_tokens", 0)
    return {
        "effort": effort, "served": usage.get("speed"), "stop": stop,
        "ttfb": round(ttfb, 2), "think_s": round((t_text or total) - ttfb, 2), "total_s": round(total, 2),
        "out_tok": out, "think_tok": (usage.get("output_tokens_details") or {}).get("thinking_tokens"),
        "tok_s": round(out / (total - ttfb)) if total > ttfb else None,
        "cost": round((usage.get("input_tokens", 0) * PRICE_IN + out * PRICE_OUT) / 1e6, 4),
        "answer": int(answers[-1].replace(",", "")) if answers else None,
    }


def worker(name, prompt, truth):
    for effort in EFFORTS:
        with lock:
            if state["spent"] >= BUDGET:
                print(f"budget ${BUDGET} reached; skipping {name}/{effort}", flush=True)
                return
        r = None
        for attempt in range(3):
            try:
                r = call(effort, prompt)
                break
            except urllib.error.HTTPError as e:
                wait = float(e.headers.get("retry-after") or 15)
                msg = e.read().decode()[:200]
                with lock:
                    print(f"{name}/{effort}: HTTP {e.code} {msg}", flush=True)
                if e.code not in (429, 529) or attempt == 2:
                    r = {"effort": effort, "error": f"HTTP {e.code}: {msg}"}
                    break
                time.sleep(wait)
            except Exception as e:  # timeouts, stream errors
                r = {"effort": effort, "error": repr(e)[:200]}
                break
        r.update(problem=name, truth=truth, correct=r.get("answer") == truth)
        with lock:
            state["spent"] += r.get("cost", 0)
            results.append(r)
            print(json.dumps(r), flush=True)


threads = [threading.Thread(target=worker, args=p) for p in PROBLEMS]
start = time.perf_counter()
for t in threads:
    t.start()
for t in threads:
    t.join()
wall = time.perf_counter() - start

with open(OUT, "w") as f:
    json.dump(results, f, indent=1)
print(f"\nwall {wall:.0f}s, spent ${state['spent']:.2f}; results in {OUT}")
print(f"{'problem':7} {'effort':6} {'think tok':>9} {'think s':>8} {'total s':>8} {'tok/s':>6} {'cost $':>7}  ok")
names = [p[0] for p in PROBLEMS]
for r in sorted(results, key=lambda r: (names.index(r["problem"]), EFFORTS.index(r["effort"]))):
    if "error" in r:
        print(f"{r['problem']:7} {r['effort']:6} ERROR {r['error']}")
        continue
    tt = r["think_tok"] if r["think_tok"] is not None else "?"
    ok = "yes" if r["correct"] else f"NO ({r['answer']}, stop={r['stop']})"
    print(f"{r['problem']:7} {r['effort']:6} {tt:>9} {r['think_s']:>8} {r['total_s']:>8} {r['tok_s']:>6} {r['cost']:>7}  {ok}")
print("\nper effort (sum over problems)")
for e in EFFORTS:
    rs = [r for r in results if r["effort"] == e and "error" not in r]
    if rs:
        print(f"{e:6} think tok {sum(r['think_tok'] or 0 for r in rs):>7}  out tok {sum(r['out_tok'] for r in rs):>7}"
              f"  time {sum(r['total_s'] for r in rs):6.1f}s  cost ${sum(r['cost'] for r in rs):.3f}"
              f"  correct {sum(r['correct'] for r in rs)}/{len(rs)}")
