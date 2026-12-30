"""Fit complete, sanitized inputs before any model sees them."""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from typing import Callable, Optional, Tuple

from .models import SanitizedEvidence


def check_limit(value: int) -> int:
    if type(value) is not int or not 1 <= value <= 32_000:
        raise ValueError("context_tokens must be an integer from 1 to 32000")
    return value


def estimate(payload: dict) -> int:
    # Provider tokenizers and hidden instructions differ. Use a single
    # reproducible estimate for JSON-heavy inputs, including question text.
    size = len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    return (size + 2) // 3


@dataclass
class ContextBudget:
    limit: int
    builders: Tuple[Callable, ...] = ()
    candidates_removed: int = 0
    trimmed_alerts: int = 0
    too_large: int = 0
    peak_estimate: int = 0

    def __post_init__(self):
        check_limit(self.limit)

    def summary(self):
        return {
            "limit_tokens": self.limit,
            "peak_estimated_tokens": self.peak_estimate,
            "trimmed_alerts": self.trimmed_alerts,
            "candidates_removed": self.candidates_removed,
            "too_large": self.too_large,
        }

    def fit(self, evidence: SanitizedEvidence, *, replay: bool = False,
            priority: Tuple[str, ...] = ()) -> Optional[SanitizedEvidence]:
        """Use the same evidence for all adapters, without consulting outcomes."""
        def size(item):
            return max([estimate(item.to_payload())] + [
                estimate(build(item, replay=replay)) for build in self.builders
            ])

        measured = size(evidence)
        if measured <= self.limit:
            self.peak_estimate = max(self.peak_estimate, measured)
            return evidence

        # Never change a verified control or turn a comparison into an
        # apparently isolated alert. Preserve slot names and relative order.
        best = None
        lo, hi = 1, len(priority) - 1
        while lo <= hi:
            mid = (lo + hi) // 2
            keep = set(priority[:mid])
            trial = replace(evidence, candidates=tuple(c for c in evidence.candidates if c.slot in keep))
            measured = size(trial)
            if measured <= self.limit:
                best = trial
                self.peak_estimate = max(self.peak_estimate, measured)
                lo = mid + 1
            else:
                hi = mid - 1
        if best is None:
            self.too_large += 1
        else:
            self.trimmed_alerts += 1
            self.candidates_removed += len(evidence.candidates) - len(best.candidates)
        return best
