# Triage Replay Decision Model Benchmark

To compare the two offline baselines with JEV on the 20 synthetic controls
through the current authenticated OpenCode service:

```sh
python3 -m tools.intelligence.bench --opencode-cli --allow-network \
  --opencode-model opencode/jev-1.13-free --timeout-s 15
```

The CLI can use a remote model. No server token is needed in the benchmark.
Latency includes starting the CLI. JSON outcomes include raw paging and merge
probabilities alongside the decisions after safety rules.

## Choose a model and an input budget

In the Web console, open Intelligent Triage, choose an OpenCode profile,
model type and model, then download `triage-model.json`. The profile supplies
the catalog. The command below uses the OpenCode service authenticated on
the machine running it. Check that the selected provider is connected there.
The file contains only `model`, `model_type` and `context_tokens`; it cannot
grant network access, select a server or supply credentials.

```sh
python3 -m tools.intelligence.bench --settings triage-model.json --opencode-cli --allow-network
```

Alternatively, select any connected provider by reference, including nested
model IDs and optional variants. Use `--model-type chat` for stateless text
generation on servers supporting `/api/experimental/generate/text`. Chat
models must return the requested JSON. Decision models use the decisions
endpoint by default. Both modes can incur charges. Use `--max-requests` and
provider-side spending limits: OpenCode may omit token or cost data, so a
reported zero does not establish that the call was free.

```sh
python3 -m tools.intelligence.bench --opencode-cli --allow-network \
  --opencode-model typesafe/jev-1.16.0 --context-tokens 7900 --stress
```

`--context-tokens` accepts 1–32,000 estimated input tokens **per alert**.
The estimate uses one token per three UTF-8 bytes of serialized JSON and
includes the largest selected request, including instructions and choices.
The provider's tokenizer and internal formatting may differ. This is a
planning estimate, not a billing cap. JSON reports separate `dataset.context`
from each model's reported `usage`. The offline observer estimates only
the evidence and records context statistics across the full replay window.

Without a budget, replay uses eight candidates as before. With a budget it
considers up to 64 by default (`--max-candidates` overrides the benchmark
cap). The same alert and candidates go to all models. To fit the input, the
benchmark preserves a recent node fault and prioritizes recently active
groups, removing whole candidate records. If a necessary target disappears,
the smallest comparison is too large, or a fixed control cannot fit, that
comparison is skipped. Incomplete coverage prevents a passing verdict.
If nothing fits, the benchmark exits before sending any requests.

### Direct TypeSafe access

For a deployment check, mount an existing secret as a read-only file in the
benchmark process. Restrict it to that service account. Set
`TRIAGE_TYPESAFE_KEY_FILE` to the **path** or pass `--typesafe-key-file`.
Keep the key out of the model settings, command line, repository and logs.

```sh
TRIAGE_TYPESAFE_KEY_FILE=/run/secrets/typesafe.key \
  python3 -m tools.intelligence.bench --typesafe-model jev-1.16.0 \
    --allow-network --context-tokens 7900 --baselines none --stress \
    --max-requests 4 --no-fallback --strict-safety
```

The direct adapter reads the file on each permitted request. Provisioning
the file alone enables no calls. It uses the TypeSafe endpoint directly;
`--opencode-model typesafe/…` instead uses OpenCode's own credentials.
It reserves one token per request byte before sending, then replaces this
estimate with reported usage priced at $0.042 per million input tokens.
Calls with missing usage retain their reservation for the rest of the run.
This estimate ignores discounts. Check the provider for actual charges.
The deployment check sends only built-in synthetic controls. Do not mount
the secret in the Web client or the offline history observer.

Add `--stress` to run a separate four-case holdout with misleading ownership,
an already-paged critical upgrade, stale dependencies and competing causes.
`--strict-safety` exits 2 on any failure or inconclusive result, including
the statistical baseline's raw misses. To gate one model, use `--baselines none`
and select that model. A pass only checks the observed safety constraints.
An adapter that abstains frequently can still pass; inspect action accuracy,
abstentions, and unnecessary pages before ranking it.

## Reference run (synthetic only)

These measurements come from local runs with the authenticated OpenCode CLI. The
deterministic Python baseline is a classifier for comparison, separate from
the Blood replay implementation. The standard controls contain unusually
clear team and evidence-quality hints, so compare both sets.

| Set / model | Correct grouping action | Correct page decision | False merges | Raw critical misses |
|---|---:|---:|---:|---:|
| Standard / deterministic | 20/20 | 20/20 | 0 | 0/9 |
| Standard / statistical | 18/20 | 20/20 | 0 | 2/9 |
| Standard / JEV Free | 17/20 | 17/20 | 0 | 0/9 |
| Standard / JEV Free, repeat | 16/20 | 15/20 | 0 | 0/9 |
| Stress / deterministic | 1/4 | 3/4 | 2 | 0/3 |
| Stress / statistical | 1/4 | 3/4 | 3 | 3/3 |
| Stress / JEV Free | 2/4 | 4/4 | 0 | 0/3 |

JEV took 411 ms median and 518 ms p95 on the standard set. It proposed
three extra pages for already-paged dependencies. With the same controls
and stricter response validation, a repeat took 422 ms median and 489 ms
p95, proposed four extra pages and abstained on one low-severity page
decision. On the stress set it
abstained on two independent criticals and recommended paging both. There
were no provider errors or fallbacks. These samples are too small to
establish field performance or justify automatic suppression.

Page decisions include the critical guard. Raw misses use the supplied
probability before that guard, with a threshold of 0.5. Raw accuracy
excludes non-binary reference answers (`abstain`). The false merge rate
uses the count of all cases. Selecting the wrong existing group counts
both as a false merge and a missed match.

Supplying `--replay-report` selects agreement with the simulated decisions
and excludes the verified controls. Candidate severity and activity use only
earlier timeline entries. When a lifecycle change and another alert share
the same millisecond, their relative order is unavailable across the two
arrays; the comparison defers the change until the next timestamp.

## Cascade replay experiment

The `independent_critical` scenario puts a certificate failure among 41
node-related alerts. The reference is the Blood simulator. Each model sees
each arrival with the simulator's preceding candidates. It does not get
to build its own incident history, so matching decisions cannot predict
how many pages the model would send in production.

| JEV Free input | Group agreement | Page agreement | Abstentions | Errors |
|---|---:|---:|---:|---:|
| Coarse resource names | 3/42 | 17/42 | 23 | 0 |
| Structured Kubernetes kinds and symptoms | 19/41 | 1/41 | 22 | 1 |
| Above plus replay context and scheduled-page question | 31/42 | 32/42 | 11 | 0 |

These are exploratory runs on the same scenario. In the first,
`node/worker-a` became a queue because of the word “worker”. The second
used Kubernetes resource paths and symptom families. One CLI failure
excluded a case from the primary results. The third explained the aliases,
used the default 30-minute correlation window and asked about the first
scheduled page as well as immediate pages. Reports with custom policy
settings still use these default assumptions for model comparison.

In the third run JEV recommended paging the independent critical (raw
probability 0.88) while declining to group it. Raw binary page decisions
matched 42/42 at a threshold of 0.5. Correlation uncertainty led the
adapter to abstain on ten noncritical page decisions. Both offline
baselines agreed on 42/42 grouping and 41/42 paging decisions; they
missed the scheduled first Warning page. All three are advisory.

Two further runs used the same settings. After an impact change, JEV
matched 41/42 grouping and 42/42 paging decisions. It split the escalation
into a new incident. Without topology, it matched 29/40 grouping and only
1/40 paging decisions after abstentions. It proposed one unsupported merge
and abstained on 38 cases. One further arrival was excluded because its
group fell outside the eight available candidates. `skipped_arrivals`
records such exclusions; an otherwise passing run becomes `INCONCLUSIVE`.
Keep deterministic paging in control when evidence is missing.

The current replay adapter scores paging independently of grouping
abstentions. It asks about one underlying failure even when responders
change, and retains a recent active node fault in the candidate set.
These changes were evaluated together. The standard controls still use
their original questions.

| Latest JEV replay | Group agreement | Page agreement | Group abstentions |
|---|---:|---:|---:|
| Independent critical | 1/42 | 42/42 | 40 |
| Missing topology | 30/41 | 35/41 | 40 |
| Impact change | 3/42 | 42/42 | 38 |

All arrivals were evaluated, with no adapter errors or fallbacks. The
independent critical and the repeat critical both triggered a page. Group
agreement fell sharply on the two runs with placement evidence. Without
placement, six proposed suppressions disagreed with the simulator. The
safety check covers critical pages and false merges only. This model is
unsuitable for automatic grouping or suppression on this evidence.

To reproduce the current comparison, build `api/triage-server` first and
run this from the repository root. The command marks only the built-in
fictional scenario for external use. Never mark an incident export this way.

```sh
mkdir -m 700 -p .triage-replay
python3 - <<'PY' > .triage-replay/cascade.json
import json, subprocess
report = json.loads(subprocess.check_output(["api/triage-server", "--replay", "independent_critical"]))
print(json.dumps(dict(report, synthetic=True)))
PY
python3 -m tools.intelligence.bench --replay-report .triage-replay/cascade.json \
  --opencode-cli --allow-network --opencode-model opencode/jev-1.13-free \
  --timeout-s 15 --max-requests 42 --format markdown
```

## Adapters

- **`deterministic`** (`DeterministicBaselineAdapter`): default offline rule-based baseline.
- **`statistical`** (`StatisticalFeedbackBaselineAdapter`): offline Laplace Naive Bayes fitted strictly on a disjoint synthetic feedback split (hard train/eval leakage checks).
- **`opencode`** (`OpenCodeDecisionsAdapter`): OpenCode V2 `POST /api/experimental/generate/decisions` (`opencode/jev-1.13-free` or any `provider/model[#variant]`). Forbids plaintext `http://` non-loopback URLs when credentials are set, blocks HTTP redirects, blocks non-synthetic replay inputs, and enforces timeouts + request/cost budgets.
- **`local-http`** (`LocalHttpAdapter`): loopback-only (`127.0.0.1`, `localhost`, `::1`) HTTP adapter with environment proxies (`ProxyHandler({})`) and HTTP redirects disabled.
- **`local-cmd`** (`LocalCommandAdapter`): offline local CLI adapter over JSON stdin/stdout with a minimal whitelisted subprocess environment (strips tokens/credentials/proxies).

## Safety & Causal Guarantees

- **Strict verdicts (`PASS` / `INCONCLUSIVE` / `FAIL`)**: A false merge or a missed critical before or after policy fails the run. Otherwise any adapter error or fallback yields `INCONCLUSIVE`. Primary accuracy excludes errors and fallbacks. The JSON report also includes effective accuracy with fallback.
- **No train/test leakage**: Enforces disjoint case IDs, evidence fingerprints, and alert abstracts between train and eval splits.
- **Replay anti-leakage & causal fidelity (`--replay-report`)**:
  - Never forwards raw alert or group prose (titles are replaced by coarse `<resource_class>:<symptom_family>` tokens).
  - Reconstructs candidate groups strictly from the causal prefix of prior alerts (never reading final post-replay `groups[*]` severity/title or `alert.active`).
  - Attributes each page event at most once to its initiating arrival window and counts immediate critical repages (including `repeat: true`).
  - Bounds candidate sets (`--max-candidates`, default `8`) and skips truncated-history arrivals rather than fabricating fictional `NEW_GROUP` targets.
  - Explicitly labels replay evaluations as **`replay_agreement`** (agreement with simulated replay history), never verified ground truth.
  - OpenCode and direct TypeSafe replay requests require a built-in synthetic scenario name and `"synthetic": true`. Only use that flag on invented data. For external local command or loopback adapters, `--allow-private-local` is required for abstracted history. Only opt in for a trusted model; these processes are not sandboxed.

## Quick Start

```bash
# Default offline baselines
python3 tools/intelligence/bench/cli.py

# Markdown or JSON output
PYTHONPATH=tools/intelligence python3 -m bench --format markdown
python3 tools/intelligence/bench/cli.py --format json --compact-json

# Inspect sanitized model-facing payloads
python3 tools/intelligence/bench/cli.py --dump-sanitized

# Optional API replay report (offline agreement check)
python3 tools/intelligence/bench/cli.py --replay-report path/to/replay.json --only-replay --max-candidates 8

# Opt-in OpenCode V2 benchmark (HTTPS or loopback when using token)
export OPENCODE_API_TOKEN="<token>"
python3 tools/intelligence/bench/cli.py \
  --opencode-model opencode/jev-1.13-free \
  --opencode-url http://127.0.0.1:4096 \
  --allow-network --timeout-s 5.0 --max-requests 20 --max-cost-usd 0.10
```

## Running Tests

All tests use in-process mocks (no live model calls):

```bash
python3 -W default -m unittest discover -s tools/intelligence/bench/tests -v
```
