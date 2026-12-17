"""Benchmark Opus 5.5 standard vs fast mode via the raw Messages API (streaming).

Measures time to first token (TTFT), output tokens/second after the first token,
and total wall time. Runs alternate standard/fast to spread out network noise.
Usage: python3 -I bench.py [runs_per_speed]
"""
import json, os, sys, time, urllib.request

KEY = os.environ["ANTHROPIC_API_KEY"]
RUNS = int(sys.argv[1]) if len(sys.argv) > 1 else 5
PROMPTS = [
    "Write a detailed 700-word explainer on how glaciers carve U-shaped valleys.",
    "Write a detailed 700-word explainer on how night trains are scheduled across borders.",
    "Write a detailed 700-word explainer on how hostels price dorm beds by season.",
    "Write a detailed 700-word explainer on how volcanic islands form and erode.",
    "Write a detailed 700-word explainer on how airline award seats are released.",
]


def run(speed, prompt):
    body = {
        "model": "claude-opus-5-5",
        "max_tokens": 1500,
        "stream": True,
        "output_config": {"effort": "low"},
        "messages": [{"role": "user", "content": prompt}],
    }
    if speed == "fast":
        body["speed"] = "fast"
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages",
        data=json.dumps(body).encode(),
        headers={"x-api-key": KEY, "anthropic-version": "2023-06-01",
                 "content-type": "application/json"},
    )
    t0 = time.perf_counter()
    first = None
    usage = {}
    with urllib.request.urlopen(req, timeout=300) as resp:
        for raw in resp:
            line = raw.decode().strip()
            if not line.startswith("data:"):
                continue
            ev = json.loads(line[5:])
            if ev["type"] == "content_block_delta" and first is None:
                first = time.perf_counter()
            elif ev["type"] == "message_start":
                usage.update(ev["message"]["usage"])
            elif ev["type"] == "message_delta":
                usage.update(ev.get("usage", {}))
    end = time.perf_counter()
    out = usage.get("output_tokens", 0)
    return {
        "speed": speed,
        "served": usage.get("speed"),
        "ttft": first - t0,
        "total": end - t0,
        "out": out,
        "tps": out / (end - first) if end > first else 0,
    }


results = []
for i in range(RUNS):
    for speed in ("standard", "fast") if i % 2 == 0 else ("fast", "standard"):
        r = run(speed, PROMPTS[i % len(PROMPTS)])
        results.append(r)
        print(json.dumps({k: round(v, 2) if isinstance(v, float) else v for k, v in r.items()}), flush=True)

print("\nsummary (median)")
for speed in ("standard", "fast"):
    rs = [r for r in results if r["speed"] == speed]
    med = lambda k: sorted(r[k] for r in rs)[len(rs) // 2]
    out = sum(r["out"] for r in rs)
    price = 20 if speed == "standard" else 40
    print(f"{speed:9} ttft {med('ttft'):.2f}s  tok/s {med('tps'):.0f}  total {med('total'):.1f}s  "
          f"out {out} tok ≈ ${out * price / 1e6:.3f}")
