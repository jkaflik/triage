#!/usr/bin/env python3
"""Standalone CLI for the Triage offline decision model benchmark.

Run from repository root:
  python3 tools/intelligence/bench/cli.py
  PYTHONPATH=tools/intelligence python3 -m bench

Networking is OFF by default. Remote/HTTP adapters require explicit --allow-network.
"""

from __future__ import annotations

import argparse
from functools import partial
import json
import os
import sys
from pathlib import Path
from typing import List, Optional, Sequence

# Support running directly via `python3 tools/intelligence/bench/cli.py`.
if __package__ in (None, ""):
    _parent = str(Path(__file__).resolve().parent.parent)
    if _parent not in sys.path:
        sys.path.insert(0, _parent)
    from bench import adapters as providers
    from bench.context import ContextBudget, check_limit
    from bench.adapters import (
        DecisionAdapter,
        DeterministicBaselineAdapter,
        LocalCommandAdapter,
        LocalHttpAdapter,
        OpenCodeDecisionsAdapter,
        StatisticalFeedbackBaselineAdapter,
    )
    from bench.datasets import load_verified_synthetic_splits, load_stress_cases
    from bench.models import DecisionCase
    from bench.replay import parse_replay_report_with_meta
    from bench.runner import (
        format_report_markdown,
        format_report_table,
        run_benchmark,
    )
else:
    from . import adapters as providers
    from .context import ContextBudget, check_limit
    from .adapters import (
        DecisionAdapter,
        DeterministicBaselineAdapter,
        LocalCommandAdapter,
        LocalHttpAdapter,
        OpenCodeDecisionsAdapter,
        StatisticalFeedbackBaselineAdapter,
    )
    from .datasets import load_verified_synthetic_splits, load_stress_cases
    from .models import DecisionCase
    from .replay import parse_replay_report_with_meta
    from .runner import (
        format_report_markdown,
        format_report_table,
        run_benchmark,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="triage-decision-bench",
        description=(
            "Offline Python 3 stdlib decision model benchmark for Triage replay. "
            "Runs deterministic & learned statistical baselines offline by default; "
            "OpenCode V2 and local HTTP/CLI adapters are pluggable and opt-in."
        ),
    )
    parser.add_argument("--stress", action="store_true", help="Run the harder holdout instead of the standard controls.")
    parser.add_argument(
        "--baselines",
        default="deterministic,statistical",
        help="Comma-separated offline baselines to run: deterministic, statistical, none (default: deterministic,statistical)",
    )
    parser.add_argument(
        "--opencode-model",
        action="append",
        default=[],
        help=(
            "OpenCode V2 model ref (repeatable), e.g. opencode/jev-1.13-free "
            "or provider/model#variant. Requires --allow-network and --opencode-url or --opencode-cli."
        ),
    )
    parser.add_argument("--model-type", choices=("decision", "chat"),
                        help="OpenCode generation endpoint for --opencode-model (default: decision).")
    parser.add_argument("--settings", type=Path,
                        help="Local model, model_type and context_tokens JSON exported by Triage.")
    parser.add_argument("--context-tokens", type=int,
                        help="Estimated input tokens per alert (1–32000); omit to use only the candidate cap.")
    parser.add_argument("--typesafe-model", help="Direct TypeSafe Jev model, e.g. jev-1.16.0.")
    parser.add_argument("--typesafe-key-file", default=os.environ.get("TRIAGE_TYPESAFE_KEY_FILE"),
                        help="File containing the TypeSafe key (default: TRIAGE_TYPESAFE_KEY_FILE).")
    transport = parser.add_mutually_exclusive_group()
    transport.add_argument("--opencode-cli", action="store_true",
                           help="Use the current authenticated OpenCode service via opencode api.")
    transport.add_argument(
        "--opencode-url",
        default="",
        help="OpenCode V2 server base URL (e.g. http://127.0.0.1:4096). Used only with --allow-network.",
    )
    parser.add_argument(
        "--opencode-token-env",
        default="OPENCODE_API_TOKEN",
        help="Environment variable holding optional OpenCode Bearer token (default: OPENCODE_API_TOKEN).",
    )
    parser.add_argument(
        "--local-http-url",
        default="",
        help="Loopback-only local model HTTP URL (127.0.0.1/localhost/::1). Requires --allow-network.",
    )
    parser.add_argument("--allow-private-local", action="store_true",
                        help="Allow a trusted local HTTP/command adapter to see abstracted history.")
    parser.add_argument(
        "--local-cmd",
        default="",
        help="Offline local model CLI command reading sanitized JSON on stdin and printing decision JSON on stdout.",
    )
    parser.add_argument(
        "--allow-network",
        action="store_true",
        help="Explicit opt-in required before any HTTP request is made.",
    )
    parser.add_argument(
        "--timeout-s",
        type=float,
        default=5.0,
        help="CLI timeout or HTTP socket timeout in seconds (default: 5.0, max: 60.0).",
    )
    parser.add_argument(
        "--max-requests",
        type=int,
        default=20,
        help="Maximum requests per external/local adapter per run (default: 20).",
    )
    parser.add_argument(
        "--max-cost-usd",
        type=float,
        default=0.10,
        help="Stop at reported spend (default: 0.10 USD; zero disables calls). OpenCode may omit costs.",
    )
    parser.add_argument(
        "--no-fallback",
        action="store_true",
        help="Disable deterministic fallback on external/local adapter errors (for raw failure inspection).",
    )
    parser.add_argument(
        "--replay-report",
        action="append",
        default=[],
        help="Optional path(s) to Triage API replay report JSON file(s). Sanitized before model evaluation.",
    )
    parser.add_argument(
        "--max-candidates",
        type=int,
        help="Candidate cap per replay alert (default: 8, or 64 with a token budget).",
    )
    parser.add_argument(
        "--only-replay",
        action="store_true",
        help="Require a --replay-report. Replay files always run separately from synthetic controls.",
    )
    parser.add_argument(
        "--format",
        choices=("table", "markdown", "json"),
        default="table",
        help="Output format (default: table).",
    )
    parser.add_argument(
        "--json-out",
        default="",
        help="Optional file path to write full JSON benchmark report.",
    )
    parser.add_argument(
        "--compact-json",
        action="store_true",
        help="Omit per-case outcomes from JSON output.",
    )
    parser.add_argument(
        "--dump-sanitized",
        action="store_true",
        help="Print sanitized model-facing evidence payloads and exit (verifies zero ID/label leakage).",
    )
    parser.add_argument(
        "--strict-safety",
        action="store_true",
        help="Exit with code 2 on false merges, missed critical pages, provider failures or incomplete coverage.",
    )
    return parser


def configure_models(args) -> Optional[ContextBudget]:
    if args.settings:
        if args.opencode_model or args.model_type or args.context_tokens is not None or args.typesafe_model:
            raise ValueError("Choose --settings or explicit model and context options.")
        try:
            data = json.loads(args.settings.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ValueError("Cannot read model settings JSON.") from None
        if (not isinstance(data, dict) or set(data) != {"model", "model_type", "context_tokens"}
                or not isinstance(data["model"], str) or data["model_type"] not in ("decision", "chat")):
            raise ValueError("Expected only model, model_type (decision or chat), and context_tokens.")
        args.context_tokens = check_limit(data["context_tokens"])
        args.opencode_model = [data["model"]]
        args.model_type = data["model_type"]
    args.model_type = args.model_type or "decision"
    if args.typesafe_model and not args.typesafe_key_file:
        raise ValueError("Direct TypeSafe calls require --typesafe-key-file or TRIAGE_TYPESAFE_KEY_FILE.")
    if args.max_candidates is None:
        args.max_candidates = 64 if args.context_tokens is not None else 8
    if not 1 <= args.max_candidates <= 256:
        raise ValueError("--max-candidates must be between 1 and 256")
    builders = []
    for model in args.opencode_model:
        try:
            ref = providers.parse_model_ref(model)
        except ValueError:
            raise ValueError("Expected provider/model or provider/model#variant.") from None
        build = (providers.build_chat_request if args.model_type == "chat"
                 else providers.build_opencode_decisions_request)
        builders.append(partial(build, ref))
    if args.typesafe_model:
        builders.append(partial(providers.build_typesafe_request, args.typesafe_model))
    if args.context_tokens is not None:
        return ContextBudget(args.context_tokens, tuple(builders))
    return None


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        budget = configure_models(args)
    except ValueError as exc:
        parser.error(str(exc))

    enable_fallback = not args.no_fallback
    direct = None
    if args.typesafe_model:
        try:
            direct = providers.TypeSafeDecisionsAdapter(
                args.typesafe_model, key_file=args.typesafe_key_file, allow_network=args.allow_network,
                timeout_s=args.timeout_s, max_requests=args.max_requests, max_cost_usd=args.max_cost_usd,
                enable_fallback=enable_fallback,
            )
        except ValueError:
            parser.error("Invalid TypeSafe model or connection settings.")
    if args.allow_network and args.opencode_model and not args.dump_sanitized:
        print("OpenCode may omit charges or report zero. Use provider limits and --max-requests to control spend.",
              file=sys.stderr)

    train_cases, synthetic_eval_cases = load_verified_synthetic_splits()

    eval_cases: List[DecisionCase] = []
    if args.stress and (args.replay_report or args.only_replay):
        parser.error("Run --stress separately from replay agreement.")
    if not args.only_replay and not args.replay_report:
        controls = load_stress_cases() if args.stress else synthetic_eval_cases
        eval_cases.extend(c for c in controls if not budget or budget.fit(c.evidence) is not None)
    skipped = budget.too_large if budget else 0
    for replay_path in args.replay_report:
        cases, meta = parse_replay_report_with_meta(
            json.loads(Path(replay_path).read_text(encoding="utf-8")), max_candidates=args.max_candidates,
            budget=budget,
        )
        eval_cases.extend(cases)
        skipped += meta.skipped_truncated

    if not eval_cases:
        if budget and skipped:
            parser.error("No complete comparisons fit; increase --context-tokens or --max-candidates.")
        parser.error("No evaluation cases selected (provide --replay-report or omit --only-replay).")

    if args.dump_sanitized:
        dumped = [
            {
                "case_id": c.case_id,
                "origin": c.origin.value,
                "allow_remote_provider": c.allow_remote_provider,
                "evidence": c.evidence.to_payload(),
            }
            for c in eval_cases
        ]
        print(json.dumps(dumped, indent=2, sort_keys=True))
        return 0

    adapters: List[DecisionAdapter] = []
    baseline_names = [b.strip().lower() for b in args.baselines.split(",") if b.strip()]
    if "none" not in baseline_names:
        for bname in baseline_names:
            if bname == "deterministic":
                adapters.append(DeterministicBaselineAdapter())
            elif bname == "statistical":
                adapters.append(StatisticalFeedbackBaselineAdapter(train_cases))
            else:
                parser.error(f"Unknown baseline {bname!r}; expected deterministic, statistical, or none.")

    auth_token = os.environ.get(args.opencode_token_env) or None

    for model_ref in args.opencode_model:
        adapters.append(
            OpenCodeDecisionsAdapter(
                model=model_ref,
                model_type=args.model_type,
                base_url=args.opencode_url,
                use_cli=args.opencode_cli,
                allow_network=args.allow_network,
                timeout_s=args.timeout_s,
                max_requests=args.max_requests,
                max_cost_usd=args.max_cost_usd,
                auth_token=auth_token,
                enable_fallback=enable_fallback,
            )
        )

    if direct:
        adapters.append(direct)

    if args.local_http_url:
        adapters.append(
            LocalHttpAdapter(
                url=args.local_http_url,
                allow_private=args.allow_private_local,
                allow_network=args.allow_network,
                timeout_s=args.timeout_s,
                max_requests=args.max_requests,
                enable_fallback=enable_fallback,
            )
        )

    if args.local_cmd:
        adapters.append(
            LocalCommandAdapter(
                command=args.local_cmd,
                allow_private=args.allow_private_local,
                timeout_s=args.timeout_s,
                max_requests=args.max_requests,
                enable_fallback=enable_fallback,
            )
        )

    if not adapters:
        parser.error("No adapters configured to benchmark.")

    report = run_benchmark(eval_cases, adapters, skipped_arrivals=skipped)
    if budget:
        report.dataset_summary["context"] = budget.summary()

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(report.to_dict(include_outcomes=not args.compact_json), indent=2) + "\n",
            encoding="utf-8",
        )

    if args.format == "json":
        print(json.dumps(report.to_dict(include_outcomes=not args.compact_json), indent=2))
    elif args.format == "markdown":
        print(format_report_markdown(report))
    else:
        print(format_report_table(report))

    if args.strict_safety and any(not sc.safety_passed for sc in report.scorecards):
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
