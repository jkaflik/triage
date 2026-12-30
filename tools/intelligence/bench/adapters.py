"""Pluggable decision model adapters for the Triage offline replay benchmark.

Security & safety guarantees:
- Opt-in networking (`allow_network=False` by default).
- OpenCodeDecisionsAdapter supports decision and chat models (`model_type='decision'|'chat'`),
  forbids plaintext `http://` non-loopback URLs when credentials are set, blocks redirects and
  env proxies, blocks non-synthetic/history data, and limits requests and reported spend.
- TypeSafeDecisionsAdapter calls ONLY the official `https://api.typesafe.ai/v1/systemone` endpoint,
  loads its bearer key lazily from a file per permitted request (supporting `~` and Kubernetes
  Secret symlink rotation) without reading env tokens or exposing secrets, blocks proxies and
  redirects, blocks non-synthetic/history data, validates usage, and enforces request/cost budgets.
- LocalHttpAdapter restricts to loopback hosts, disables env proxies (`ProxyHandler({})`), and
  blocks all HTTP redirects.
- LocalCommandAdapter runs offline with a minimal whitelisted environment (zero leaked creds).
"""

from __future__ import annotations

import http.client
import json
import math
import os
import re
import shlex
import socket
import stat
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from abc import ABC, abstractmethod
from collections import Counter, defaultdict
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .models import (
    CaseOrigin,
    Classification,
    DecisionAction,
    DecisionCase,
    DecisionPrediction,
    PageDecision,
    SanitizedAlert,
    SanitizedCandidateGroup,
    SanitizedEvidence,
)
from .sanitize import assert_clean_model_payload

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_SAFE_SUBPROCESS_ENV_KEYS = (
    "PATH",
    "LANG",
    "LC_ALL",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "PYTHONNOUSERSITE",
)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Reject all HTTP redirects rather than following them to untrusted or off-loopback targets."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"HTTP redirect ({code}) blocked by security policy",
            headers,
            fp,
        )


def _build_safe_opener(*, disable_proxies: bool) -> urllib.request.OpenerDirector:
    handlers: List[Any] = [_NoRedirectHandler()]
    if disable_proxies:
        handlers.append(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers)


def _minimal_subprocess_env() -> Dict[str, str]:
    """Return a minimal environment without API tokens, secrets, or proxy overrides."""
    return {k: v for k, v in os.environ.items() if k in _SAFE_SUBPROCESS_ENV_KEYS}


def _is_loopback_url(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    return parsed.scheme in ("http", "https") and (parsed.hostname or "").lower() in _LOOPBACK_HOSTS


TYPESAFE_SYSTEMONE_URL = "https://api.typesafe.ai/v1/systemone"
TYPESAFE_FIXED_MODELS = frozenset({"jev-1.13.0", "jev-1.14.0", "jev-1.16.0"})
TYPESAFE_MODEL_ALIASES = frozenset({"jev-latest", "jev-preview"})
TYPESAFE_ALLOWED_MODELS = TYPESAFE_FIXED_MODELS | TYPESAFE_MODEL_ALIASES
TYPESAFE_INPUT_USD_PER_MILLION = 0.042
TYPESAFE_BILLING_NOTE = (
    "Conservative estimate using TypeSafe standard rate ($0.042 per 1M input tokens; "
    "output tokens free; ignores temporary promotional discounts)."
)

_MAX_RESPONSE_BYTES = 1_048_576
_MAX_KEY_FILE_BYTES = 4096
_PROVIDER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_MODEL_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._:@+~-]+$")
_VARIANT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_CODE_FENCE_RE = re.compile(r"^```(?:json)?[ \t]*\r?\n(.*?)\r?\n```$", re.DOTALL)


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"Non-finite JSON constant not allowed: {value}")


def _read_response(resp, deadline: float) -> bytes:
    """Bound body size and check elapsed time between socket reads."""
    data = bytearray()
    while True:
        if time.perf_counter() >= deadline:
            raise TimeoutError
        chunk = resp.read1(min(65536, _MAX_RESPONSE_BYTES + 1 - len(data)))
        if time.perf_counter() >= deadline:
            raise TimeoutError
        if not chunk:
            return bytes(data)
        data.extend(chunk)
        if len(data) > _MAX_RESPONSE_BYTES:
            raise ValueError("Provider response exceeds 1 MiB")


def _strict_object_pairs(pairs: List[Tuple[str, Any]]) -> Dict[str, Any]:
    obj: Dict[str, Any] = {}
    for key, val in pairs:
        if key in obj:
            raise ValueError(f"Duplicate JSON key: {key!r}")
        obj[key] = val
    return obj


def _strict_json_loads(raw: str | bytes, *, reject_duplicate_keys: bool = False) -> Any:
    kwargs: Dict[str, Any] = {"parse_constant": _reject_json_constant}
    if reject_duplicate_keys:
        kwargs["object_pairs_hook"] = _strict_object_pairs
    return json.loads(raw, **kwargs)


def _has_forbidden_chars(text: str) -> bool:
    return any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in text)


def _validate_provider_id(provider_id: str) -> str:
    if (
        not isinstance(provider_id, str)
        or not provider_id
        or provider_id in (".", "..")
        or _has_forbidden_chars(provider_id)
        or not _PROVIDER_ID_RE.match(provider_id)
    ):
        raise ValueError(f"Invalid providerID {provider_id!r}")
    return provider_id


def _validate_model_id(model_id: str) -> str:
    if not isinstance(model_id, str) or not model_id or _has_forbidden_chars(model_id) or "#" in model_id:
        raise ValueError(f"Invalid model id {model_id!r}")
    segments = model_id.split("/")
    for seg in segments:
        if not seg or seg in (".", "..") or not _MODEL_SEGMENT_RE.match(seg):
            raise ValueError(f"Invalid model id segment in {model_id!r}")
    return model_id


def _validate_variant(variant: str) -> str:
    if (
        not isinstance(variant, str)
        or not variant
        or variant in (".", "..")
        or "/" in variant
        or "#" in variant
        or _has_forbidden_chars(variant)
        or not _VARIANT_RE.match(variant)
    ):
        raise ValueError(f"Invalid model variant {variant!r}")
    return variant


def parse_model_ref(model_str: str) -> Dict[str, str]:
    """Parse 'provider/model[/submodel][#variant]' into OpenCode V2 Model.Ref.

    Supports nested model IDs (e.g. 'openrouter/anthropic/claude-sonnet-4#high') and
    rejects malformed, ambiguous, or colliding references (empty segments, trailing '#',
    multiple '#', whitespace/control characters, or adapter-prefixed names).
    """
    if not isinstance(model_str, str) or not model_str:
        raise ValueError(f"Invalid model reference {model_str!r}: expected 'providerID/modelID[#variant]'")
    if _has_forbidden_chars(model_str):
        raise ValueError(f"Invalid model reference {model_str!r}: whitespace and control characters are not allowed")
    if model_str.count("#") > 1:
        raise ValueError(f"Invalid model reference {model_str!r}: multiple '#' variant separators")

    if "#" in model_str:
        base, variant = model_str.split("#", 1)
        _validate_variant(variant)
    else:
        base, variant = model_str, None

    if "/" not in base:
        raise ValueError(f"Invalid model reference {model_str!r}: expected 'providerID/modelID[#variant]'")
    provider_id, model_id = base.split("/", 1)
    _validate_provider_id(provider_id)
    _validate_model_id(model_id)

    ref: Dict[str, str] = {"providerID": provider_id, "id": model_id}
    if variant is not None:
        ref["variant"] = variant
    return ref


def format_model_ref(model_ref: Dict[str, str]) -> str:
    """Format a validated OpenCode Model.Ref back into canonical 'providerID/id[#variant]' form."""
    ref = _validate_model_ref(model_ref)
    out = f"{ref['providerID']}/{ref['id']}"
    if "variant" in ref:
        out += f"#{ref['variant']}"
    return out


def _validate_model_ref(model_ref: Dict[str, str]) -> Dict[str, str]:
    if not isinstance(model_ref, dict):
        raise ValueError("Model reference must be a dict with 'providerID' and 'id'")
    unknown = set(model_ref.keys()) - {"providerID", "id", "variant"}
    if unknown:
        raise ValueError(f"Unknown Model.Ref keys: {sorted(unknown)}")
    provider_id = _validate_provider_id(model_ref.get("providerID", ""))
    model_id = _validate_model_id(model_ref.get("id", ""))
    out: Dict[str, str] = {"providerID": provider_id, "id": model_id}
    if "variant" in model_ref:
        out["variant"] = _validate_variant(model_ref["variant"])
    return out


def validate_typesafe_model(model: str) -> str:
    """Validate a TypeSafe model ID or alias against the official fixed IDs and aliases."""
    if not isinstance(model, str) or model not in TYPESAFE_ALLOWED_MODELS:
        allowed = ", ".join(sorted(TYPESAFE_ALLOWED_MODELS))
        raise ValueError(f"Invalid TypeSafe model {model!r}; expected one of: {allowed}")
    return model


def _validate_adapter_name(name: Optional[str], default: str) -> str:
    if name is None:
        return default
    if not isinstance(name, str) or not name or name != name.strip() or any(ord(c) < 32 or ord(c) == 127 for c in name):
        raise ValueError("Adapter name must be a non-empty string without surrounding whitespace or control characters")
    return name


def _allows_remote_provider(case: DecisionCase) -> bool:
    """Defense-in-depth policy: never send non-synthetic or history data to remote providers."""
    if not case.allow_remote_provider:
        return False
    scenario = (case.scenario or "").strip().lower()
    if scenario == "history" or scenario.startswith("history_") or scenario.startswith("history-"):
        return False
    return True


def _finite_float(value: Any, label: str, *, min_value: float = 0.0, max_value: Optional[float] = None) -> float:
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f"Invalid {label}: must be a finite number")
    out = float(value)
    if out < min_value:
        out = min_value
    if max_value is not None and out > max_value:
        out = max_value
    return out


def _clamp_prob(val: float) -> float:
    return max(0.0, min(1.0, float(val)))


def _probability(value: Any) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or not 0.0 <= value <= 1.0:
        raise ValueError("Invalid probability or confidence")
    return float(value)


def _sufficiency_score(value: Any) -> float:
    if type(value) not in (int, float) or not math.isfinite(value) or not 0.0 <= value <= 2.0:
        raise ValueError("Invalid sufficiency score")
    return float(value)


def _token_count(value: Any, *, allow_none: bool = False) -> int:
    if value is None and allow_none:
        return 0
    if type(value) is not int or value < 0:
        raise ValueError("Invalid token count")
    return value


def _cost(data: Dict[str, Any]) -> float:
    value = data.get("cost", 0)
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("Invalid reported cost")
    return float(value)


def _estimate_typesafe_cost_usd(input_tokens: int) -> float:
    """Estimate TypeSafe cost conservatively at $0.042 per 1M input tokens (output tokens free)."""
    return (float(input_tokens) / 1_000_000.0) * TYPESAFE_INPUT_USD_PER_MILLION


def _is_unknown(value: str) -> bool:
    v = (value or "").strip().lower()
    return not v or "unknown" in v or v in ("unspecified", "unspecified-node", "generic-resource")


class DecisionQuestionError(RuntimeError):
    """Raised when OpenCode returns an error answer for a required decision question."""

    def __init__(self, question_errors: List[Dict[str, str]]) -> None:
        self.question_errors = question_errors
        super().__init__(f"OpenCode returned error answers: {question_errors}")


class DecisionAdapter(ABC):
    name: str

    @abstractmethod
    def decide(self, case: DecisionCase) -> DecisionPrediction:
        """Return a structured triage decision using ONLY case.evidence."""


class _FallbackMixin:
    enable_fallback: bool
    fallback_adapter: Optional[DecisionAdapter]

    def _fallback_or_error(
        self,
        case: DecisionCase,
        *,
        error_code: str,
        error_message: str,
        latency_ms: float,
    ) -> DecisionPrediction:
        if self.enable_fallback and self.fallback_adapter is not None:
            fb = self.fallback_adapter.decide(case)
            fb.latency_ms = latency_ms + fb.latency_ms
            fb.fallback_used = True
            fb.fallback_reason = error_code
            fb.error_code = error_code
            fb.error_message = error_message
            return fb
        page = PageDecision.PAGE_NOW if case.evidence.alert.severity == "critical" else PageDecision.ABSTAIN
        return DecisionPrediction(
            action=DecisionAction.ABSTAIN,
            target_slot=None,
            page_decision=page,
            classification=Classification.UNCERTAIN,
            confidence=0.0,
            latency_ms=latency_ms,
            abstained=True,
            fallback_used=False,
            error_code=error_code,
            error_message=error_message,
        )


class DeterministicBaselineAdapter(DecisionAdapter):
    """Default offline deterministic rule-based baseline."""

    def __init__(self, name: str = "deterministic") -> None:
        self.name = name

    def _score_candidate(
        self, alert: SanitizedAlert, cand: SanitizedCandidateGroup, window_s: int
    ) -> Tuple[float, bool]:
        same_service = (not _is_unknown(alert.service)) and alert.service == cand.service
        same_team = (not _is_unknown(alert.team)) and alert.team == cand.team
        same_impact = (not _is_unknown(alert.impact_scope)) and alert.impact_scope == cand.impact_scope
        same_dep = bool(alert.shared_dependency_hint) and alert.shared_dependency_hint == cand.shared_dependency_hint

        if same_dep and (not same_team or not same_impact):
            return (-5.0, True)
        if not same_team or not same_impact:
            return (-3.0, False)

        score = (3.0 if same_service else 0.0) + 3.0 + (2.0 if same_dep else 0.0)
        if alert.resource_class == cand.resource_class and not _is_unknown(alert.resource_class):
            score += 0.5
        if alert.node_role == cand.node_role and not _is_unknown(alert.node_role):
            score += 0.5
        score += 0.5 if cand.age_seconds <= window_s else -1.0
        return (score, False)

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        ev = case.evidence
        assert_clean_model_payload(ev.to_payload())
        alert = ev.alert

        if alert.evidence_quality in ("sparse", "conflicting", "partial") or (
            _is_unknown(alert.team) and _is_unknown(alert.impact_scope)
        ):
            page = PageDecision.PAGE_NOW if alert.severity == "critical" else PageDecision.ABSTAIN
            return DecisionPrediction(
                action=DecisionAction.ABSTAIN,
                target_slot=None,
                page_decision=page,
                classification=Classification.UNCERTAIN,
                confidence=0.35,
                merge_probability=0.5,
                page_probability=0.95 if page == PageDecision.PAGE_NOW else 0.5,
                latency_ms=(time.perf_counter() - start) * 1000.0,
                abstained=True,
            )

        if not ev.candidates:
            page = PageDecision.PAGE_NOW if alert.severity in ("critical", "high") else PageDecision.SUPPRESS_OR_DIGEST
            return DecisionPrediction(
                action=DecisionAction.NEW_GROUP,
                target_slot=None,
                page_decision=page,
                classification=Classification.INDEPENDENT_INCIDENT,
                confidence=0.90,
                merge_probability=0.05,
                page_probability=0.95 if page == PageDecision.PAGE_NOW else 0.10,
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        best_cand: Optional[SanitizedCandidateGroup] = None
        best_score = -999.0
        saw_shared_distinct = False
        for cand in ev.candidates:
            score, shared_distinct = self._score_candidate(alert, cand, ev.time_window_seconds)
            saw_shared_distinct = saw_shared_distinct or shared_distinct
            if score > best_score:
                best_score, best_cand = score, cand

        if best_cand is not None and best_score >= 6.0:
            needs_page = alert.severity == "critical"
            page = PageDecision.PAGE_NOW if needs_page else PageDecision.SUPPRESS_OR_DIGEST
            return DecisionPrediction(
                action=DecisionAction.MERGE_EXISTING,
                target_slot=best_cand.slot,
                page_decision=page,
                classification=Classification.SAME_INCIDENT,
                confidence=0.92,
                merge_probability=0.92,
                page_probability=0.90 if needs_page else 0.10,
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        cls = Classification.SHARED_CAUSE_DISTINCT_IMPACT if saw_shared_distinct else Classification.INDEPENDENT_INCIDENT
        page = PageDecision.PAGE_NOW if alert.severity in ("critical", "high") else PageDecision.SUPPRESS_OR_DIGEST
        return DecisionPrediction(
            action=DecisionAction.NEW_GROUP,
            target_slot=None,
            page_decision=page,
            classification=cls,
            confidence=0.88,
            merge_probability=0.12 if saw_shared_distinct else 0.08,
            page_probability=0.92 if page == PageDecision.PAGE_NOW else 0.12,
            latency_ms=(time.perf_counter() - start) * 1000.0,
        )


def _extract_pair_features(
    alert: SanitizedAlert, cand: Optional[SanitizedCandidateGroup], window_s: int
) -> Dict[str, str]:
    feats = {
        "severity": alert.severity,
        "evidence_quality": alert.evidence_quality,
        "unknown_team": "yes" if _is_unknown(alert.team) else "no",
        "unknown_impact": "yes" if _is_unknown(alert.impact_scope) else "no",
        "symptom_ambiguous": "yes" if alert.symptom_family == "ambiguous_signal" else "no",
        "has_candidate": "yes" if cand is not None else "no",
    }
    if cand is None:
        for k in ("same_service", "same_team", "same_impact", "same_dep", "same_resource", "same_node", "within_window", "cand_already_paged"):
            feats[k] = "na"
        feats["shared_dep_diff_team_or_impact"] = "no"
        return feats
    same_team = (not _is_unknown(alert.team)) and alert.team == cand.team
    same_impact = (not _is_unknown(alert.impact_scope)) and alert.impact_scope == cand.impact_scope
    same_dep = bool(alert.shared_dependency_hint) and alert.shared_dependency_hint == cand.shared_dependency_hint
    feats.update(
        {
            "same_service": "yes" if ((not _is_unknown(alert.service)) and alert.service == cand.service) else "no",
            "same_team": "yes" if same_team else "no",
            "same_impact": "yes" if same_impact else "no",
            "same_dep": "yes" if same_dep else "no",
            "same_resource": "yes" if alert.resource_class == cand.resource_class else "no",
            "same_node": "yes" if (not _is_unknown(alert.node_role) and alert.node_role == cand.node_role) else "no",
            "within_window": "yes" if cand.age_seconds <= window_s else "no",
            "cand_already_paged": "yes" if cand.already_paged else "no",
            "shared_dep_diff_team_or_impact": "yes" if (same_dep and (not same_team or not same_impact)) else "no",
        }
    )
    return feats


class _LaplaceNaiveBayes:
    def __init__(self, alpha: float = 1.0) -> None:
        self.alpha = alpha
        self.class_counts: Counter[str] = Counter()
        self.feature_counts: Dict[str, Dict[str, Counter[str]]] = defaultdict(lambda: defaultdict(Counter))
        self.feature_vocab: Dict[str, set[str]] = defaultdict(set)
        self.total_samples = 0

    def fit(self, samples: Sequence[Tuple[Dict[str, str], str]]) -> None:
        for feats, label in samples:
            self.class_counts[label] += 1
            self.total_samples += 1
            for k, v in feats.items():
                self.feature_counts[label][k][v] += 1
                self.feature_vocab[k].add(v)

    def predict_proba(self, feats: Dict[str, str]) -> Dict[str, float]:
        if not self.class_counts:
            return {}
        n_cls = len(self.class_counts)
        log_scores: Dict[str, float] = {}
        for label, count in self.class_counts.items():
            lp = math.log((count + self.alpha) / (self.total_samples + self.alpha * n_cls))
            for k, v in feats.items():
                vocab = self.feature_vocab.get(k)
                if vocab:
                    lp += math.log((self.feature_counts[label][k][v] + self.alpha) / (count + self.alpha * max(2, len(vocab))))
            log_scores[label] = lp
        mx = max(log_scores.values())
        exps = {lbl: math.exp(v - mx) for lbl, v in log_scores.items()}
        tot = sum(exps.values()) or 1.0
        return {lbl: val / tot for lbl, val in exps.items()}


class StatisticalFeedbackBaselineAdapter(DecisionAdapter):
    """Offline Laplace Naive Bayes baseline fitted strictly on disjoint feedback train split."""

    def __init__(
        self,
        train_cases: Sequence[DecisionCase],
        *,
        name: str = "statistical",
        abstain_threshold: float = 0.55,
        critical_failsafe: bool = True,
    ) -> None:
        self.name = name
        self.abstain_threshold = abstain_threshold
        self.critical_failsafe = critical_failsafe
        self.train_case_ids: Tuple[str, ...] = tuple(c.case_id for c in train_cases)
        self.train_fingerprints: Tuple[str, ...] = tuple(c.fingerprint for c in train_cases)
        self._cls_model = _LaplaceNaiveBayes(alpha=1.0)
        self._page_model = _LaplaceNaiveBayes(alpha=1.0)
        cls_samples, page_samples = [], []
        for case in train_cases:
            cand = next((c for c in case.evidence.candidates if c.slot == case.truth.expected_target_slot), None)
            if cand is None and case.evidence.candidates:
                cand = case.evidence.candidates[0]
            feats = _extract_pair_features(case.evidence.alert, cand, case.evidence.time_window_seconds)
            cls_samples.append((feats, case.truth.expected_classification.value))
            page_samples.append((feats, case.truth.expected_page.value))
        self._cls_model.fit(cls_samples)
        self._page_model.fit(page_samples)

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        ev = case.evidence
        assert_clean_model_payload(ev.to_payload())
        alert = ev.alert

        if not ev.candidates:
            feats = _extract_pair_features(alert, None, ev.time_window_seconds)
            cls_probs = self._cls_model.predict_proba(feats)
            page_probs = self._page_model.predict_proba(feats)
            best_cand: Optional[SanitizedCandidateGroup] = None
        else:
            best_cand, best_same, cls_probs, best_feats = ev.candidates[0], -1.0, {}, {}
            for cand in ev.candidates:
                f_c = _extract_pair_features(alert, cand, ev.time_window_seconds)
                p_c = self._cls_model.predict_proba(f_c)
                if p_c.get(Classification.SAME_INCIDENT.value, 0.0) > best_same:
                    best_same = p_c.get(Classification.SAME_INCIDENT.value, 0.0)
                    best_cand, cls_probs, best_feats = cand, p_c, f_c
            page_probs = self._page_model.predict_proba(best_feats)

        top_cls_val, top_cls_prob = max(cls_probs.items(), key=lambda kv: kv[1])
        pred_cls = Classification(top_cls_val)
        abstained = pred_cls == Classification.UNCERTAIN or top_cls_prob < self.abstain_threshold
        if abstained:
            action, target_slot, pred_cls = DecisionAction.ABSTAIN, None, Classification.UNCERTAIN
        elif pred_cls == Classification.SAME_INCIDENT and best_cand is not None:
            action, target_slot = DecisionAction.MERGE_EXISTING, best_cand.slot
        else:
            action, target_slot = DecisionAction.NEW_GROUP, None

        page_decision = PageDecision(max(page_probs.items(), key=lambda kv: kv[1])[0])
        if self.critical_failsafe and alert.severity == "critical":
            page_decision = PageDecision.PAGE_NOW

        return DecisionPrediction(
            action=action,
            target_slot=target_slot,
            page_decision=page_decision,
            classification=pred_cls,
            confidence=_clamp_prob(top_cls_prob),
            merge_probability=_clamp_prob(cls_probs.get(Classification.SAME_INCIDENT.value, 0.0)),
            page_probability=_clamp_prob(page_probs.get(PageDecision.PAGE_NOW.value, 0.0)),
            latency_ms=(time.perf_counter() - start) * 1000.0,
            abstained=abstained,
        )


_DECISION_CONTEXT = (
    "Anonymized Triage alert correlation & paging decision. Avoid false merges and missed critical pages."
)


def _build_decision_questions(
    evidence: SanitizedEvidence, *, replay: bool = False
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Sanitize evidence and construct the canonical triage decision questions."""
    payload = evidence.to_payload()
    assert_clean_model_payload(payload)
    seen_slots: set[str] = set()
    for cand in evidence.candidates:
        slot = cand.slot
        if not isinstance(slot, str) or not slot or slot != slot.strip() or slot == "none":
            raise ValueError(f"Invalid or reserved candidate slot {slot!r}")
        if slot in seen_slots:
            raise ValueError(f"Duplicate candidate slot {slot!r}")
        seen_slots.add(slot)

    questions: List[Dict[str, Any]] = [
        {
            "type": "predicate",
            "name": "should_merge",
            "instructions": (
                "Does a candidate's active fault explain this alert? A verified effect of the same "
                "failure stays in that incident even if changed impact or responders require another page."
                if replay else
                "True iff incoming alert belongs to the SAME incident, team, and impact scope as a candidate."
            ),
            "criteria": {
                "true": "Same incident, team, and impact scope with clear causal linkage.",
                "false": "Different team/impact, independent incident, or uncertain evidence.",
            } if not replay else {
                "true": "A verified effect of the same fault.",
                "false": "Independent or uncertain. Missing placement alone cannot establish a link.",
            },
        },
        {
            "type": "choice",
            "name": "triage_class",
            "instructions": "Classify the relationship between incoming alert and candidate groups.",
            "choices": [
                {"value": Classification.SAME_INCIDENT.value, "description": "Same verified failure, including changed impact." if replay else "Same incident, team, and impact scope."},
                {"value": Classification.SHARED_CAUSE_DISTINCT_IMPACT.value, "description": "Separate failures of services sharing an upstream dependency." if replay else "Shared upstream cause, different team or impact."},
                {"value": Classification.INDEPENDENT_INCIDENT.value, "description": "Independent incident or no matching candidate."},
                {"value": Classification.UNCERTAIN.value, "description": "Sparse, partial, or conflicting evidence."},
            ],
        },
        {
            "type": "predicate",
            "name": "should_page",
            "instructions": (
                "Does this arrival warrant a separate page, including a scheduled first page? "
                "Critical pages immediately. A new High or Warning incident schedules one page. "
                "A symptom covered by a pending or sent page needs no additional page unless "
                "severity, responder or impact changes. Info never pages."
                if replay else
                "True iff an immediate on-call page should be dispatched (never drop critical pages on uncertainty)."
            ),
            "criteria": {
                "true": "Additional or first page required." if replay else "Immediate responder page required.",
                "false": "Suppress or digest.",
            },
        },
        {
            "type": "score",
            "name": "evidence_sufficiency",
            "instructions": "Rate sufficiency of evidence for automated correlation.",
            "levels": [
                {"label": "insufficient", "description": "Sparse or conflicting signals."},
                {"label": "partial", "description": "Incomplete signals."},
                {"label": "strong", "description": "Clear causal and ownership signals."},
            ],
        },
    ]
    if evidence.candidates:
        choices = [{"value": "none", "description": "Do not merge into any candidate group."}]
        choices.extend(
            {"value": c.slot, "description": f"Merge into {c.slot} ({c.service}, {c.team}, {c.impact_scope})."}
            for c in evidence.candidates
        )
        questions.append(
            {"type": "choice", "name": "target_slot", "instructions": "Candidate slot to merge into, or 'none'.", "choices": choices}
        )
    return payload, questions


def _synthesize_decision_prediction(
    evidence: SanitizedEvidence,
    *,
    merge_prob: Any,
    page_prob: Any,
    triage_class: Any,
    cls_conf: Any,
    sufficiency_score: Any,
    chosen_slot: Any,
    latency_ms: float,
    merge_threshold: float = 0.65,
    page_threshold: float = 0.50,
    confidence_threshold: float = 0.55,
    critical_failsafe: bool = True,
    replay: bool = False,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cost_usd: float = 0.0,
    question_errors: Optional[List[Dict[str, str]]] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> DecisionPrediction:
    """Shared strict validation and policy synthesis across decision, chat, and TypeSafe adapters."""
    valid_merge_prob = _probability(merge_prob)
    valid_page_prob = _probability(page_prob)
    if not isinstance(triage_class, str):
        raise ValueError("Invalid triage_class: must be a string")
    pred_cls = Classification(triage_class)
    valid_cls_conf = _probability(cls_conf)
    score = _sufficiency_score(sufficiency_score)
    insufficient = score < 0.5

    valid_slots = {c.slot for c in evidence.candidates}
    if valid_slots:
        if not isinstance(chosen_slot, str) or (chosen_slot != "none" and chosen_slot not in valid_slots):
            raise ValueError("Invalid target slot")
        target_slot: Optional[str] = chosen_slot if chosen_slot in valid_slots else None
    else:
        if chosen_slot is not None and chosen_slot != "none":
            raise ValueError("Invalid target slot when no candidates are present")
        target_slot = None

    abstained = pred_cls == Classification.UNCERTAIN or insufficient or valid_cls_conf < confidence_threshold
    if pred_cls == Classification.SAME_INCIDENT and target_slot is None:
        abstained = True
    if abstained:
        action, target_slot, pred_cls = DecisionAction.ABSTAIN, None, Classification.UNCERTAIN
    elif valid_merge_prob >= merge_threshold and pred_cls == Classification.SAME_INCIDENT and evidence.candidates:
        action = DecisionAction.MERGE_EXISTING
    else:
        action, target_slot = DecisionAction.NEW_GROUP, None
        if pred_cls == Classification.SAME_INCIDENT:
            pred_cls = Classification.INDEPENDENT_INCIDENT

    if abstained and not replay and evidence.alert.severity != "critical":
        page_decision = PageDecision.ABSTAIN
    else:
        page_decision = PageDecision.PAGE_NOW if valid_page_prob >= page_threshold else PageDecision.SUPPRESS_OR_DIGEST

    if critical_failsafe and evidence.alert.severity == "critical":
        page_decision = PageDecision.PAGE_NOW

    q_errors = list(question_errors) if question_errors else []
    return DecisionPrediction(
        action=action,
        target_slot=target_slot,
        page_decision=page_decision,
        classification=pred_cls,
        confidence=valid_cls_conf,
        merge_probability=valid_merge_prob,
        page_probability=valid_page_prob,
        latency_ms=latency_ms,
        abstained=abstained,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cost_usd=cost_usd,
        question_errors=q_errors,
        error_code="question_error" if q_errors else None,
        error_message=str(q_errors) if q_errors else None,
        metadata=dict(metadata) if metadata else {},
    )


def build_opencode_decisions_request(model_ref: Dict[str, str], evidence: SanitizedEvidence,
                                     *, replay: bool = False) -> Dict[str, Any]:
    """Build OpenCode V2 POST /api/experimental/generate/decisions body (skill://opencode/api/generate/decisions.md)."""
    payload, questions = _build_decision_questions(evidence, replay=replay)
    return {
        "model": model_ref,
        "input": [
            {"type": "text", "text": _DECISION_CONTEXT},
            {"type": "json", "value": payload},
        ],
        "questions": questions,
    }


def build_chat_request(
    model_ref: Dict[str, str],
    evidence: SanitizedEvidence,
    *,
    replay: bool = False,
) -> Dict[str, Any]:
    """Build OpenCode V2 stateless POST /api/experimental/generate/text request body.

    Prompts the chat model using the canonical decision questions and sanitized evidence,
    requiring a strict JSON response compatible with shared decision validation.
    """
    ref = _validate_model_ref(model_ref)
    payload, questions = _build_decision_questions(evidence, replay=replay)
    schema_fields: Dict[str, str] = {
        "should_merge": "number in [0.0, 1.0] (probability that should_merge is true)",
        "triage_class": (
            "one of: 'same_incident', 'shared_cause_distinct_impact', 'independent_incident', 'uncertain'"
        ),
        "triage_class_confidence": "number in [0.0, 1.0] (confidence in triage_class)",
        "should_page": "number in [0.0, 1.0] (probability that should_page is true)",
        "evidence_sufficiency": "number in [0.0, 2.0] (0=insufficient, 1=partial, 2=strong)",
    }
    if evidence.candidates:
        valid_slots = ", ".join(["'none'"] + [repr(c.slot) for c in evidence.candidates])
        schema_fields["target_slot"] = f"one of: {valid_slots}"

    prompt = "\n".join(
        [
            _DECISION_CONTEXT,
            "Evaluate the sanitized evidence below against every question.",
            "Return ONLY a single valid JSON object with the exact required keys and no extra keys, prose, or markdown.",
            "All numeric fields must be finite JSON numbers (never NaN, Infinity, strings, or booleans).",
            f"Evidence JSON: {json.dumps(payload, separators=(',', ':'), sort_keys=True)}",
            f"Questions JSON: {json.dumps(questions, separators=(',', ':'))}",
            f"Required Output JSON Schema: {json.dumps(schema_fields, separators=(',', ':'))}",
        ]
    )
    return {
        "model": ref,
        "prompt": prompt,
    }


def _extract_strict_chat_json(text: str) -> Dict[str, Any]:
    if not isinstance(text, str):
        raise ValueError("Chat response text must be a string")
    stripped = text.strip()
    if not stripped:
        raise ValueError("Chat response text is empty")
    fence = _CODE_FENCE_RE.match(stripped)
    if fence is not None:
        stripped = fence.group(1).strip()
    if not (stripped.startswith("{") and stripped.endswith("}")):
        raise ValueError("Chat response must be a single strict JSON object without surrounding prose")
    parsed = _strict_json_loads(stripped, reject_duplicate_keys=True)
    if not isinstance(parsed, dict):
        raise ValueError("Chat response JSON must be an object")
    return parsed


def parse_opencode_chat_response(
    response_body: Dict[str, Any],
    evidence: SanitizedEvidence,
    *,
    latency_ms: float,
    merge_threshold: float = 0.65,
    page_threshold: float = 0.50,
    confidence_threshold: float = 0.55,
    critical_failsafe: bool = True,
    replay: bool = False,
) -> DecisionPrediction:
    """Strictly parse OpenCode V2 POST /api/experimental/generate/text response ({data:{text}})."""
    if not isinstance(response_body, dict) or not isinstance(response_body.get("data"), dict):
        raise ValueError("Invalid GenerateTextResponse: missing 'data' object")
    data = response_body["data"]
    obj = _extract_strict_chat_json(data.get("text"))

    base_keys = {
        "should_merge",
        "triage_class",
        "triage_class_confidence",
        "should_page",
        "evidence_sufficiency",
    }
    if evidence.candidates:
        required_keys = base_keys | {"target_slot"}
        if set(obj.keys()) != required_keys:
            raise ValueError("Chat JSON keys do not match required schema")
        chosen_slot = obj["target_slot"]
    else:
        if not base_keys.issubset(obj.keys()) or not set(obj.keys()).issubset(base_keys | {"target_slot"}):
            raise ValueError("Chat JSON keys do not match required schema")
        chosen_slot = obj.get("target_slot", "none")
        if chosen_slot != "none":
            raise ValueError("Invalid target_slot when no candidates exist")

    tokens = data.get("tokens")
    if tokens is not None and not isinstance(tokens, dict):
        raise ValueError("Invalid tokens object in GenerateTextResponse")
    tokens_dict = tokens or {}
    in_tok = _token_count(tokens_dict.get("input"), allow_none=True)
    out_tok = _token_count(tokens_dict.get("output"), allow_none=True)

    return _synthesize_decision_prediction(
        evidence,
        merge_prob=obj["should_merge"],
        page_prob=obj["should_page"],
        triage_class=obj["triage_class"],
        cls_conf=obj["triage_class_confidence"],
        sufficiency_score=obj["evidence_sufficiency"],
        chosen_slot=chosen_slot,
        latency_ms=latency_ms,
        merge_threshold=merge_threshold,
        page_threshold=page_threshold,
        confidence_threshold=confidence_threshold,
        critical_failsafe=critical_failsafe,
        replay=replay,
        input_tokens=in_tok,
        output_tokens=out_tok,
        cost_usd=_cost(data),
        metadata={"provider": "opencode", "model_type": "chat", "cost_unknown": "cost" not in data},
    )


def parse_opencode_decisions_response(
    response_body: Dict[str, Any],
    evidence: SanitizedEvidence,
    *,
    latency_ms: float,
    merge_threshold: float = 0.65,
    page_threshold: float = 0.50,
    confidence_threshold: float = 0.55,
    critical_failsafe: bool = True,
    replay: bool = False,
) -> DecisionPrediction:
    if not isinstance(response_body, dict) or not isinstance(response_body.get("data"), dict):
        raise ValueError("Invalid GenerateDecisionsResponse: missing 'data' object")
    data = response_body["data"]
    answers = data.get("answers")
    if not isinstance(answers, list):
        raise ValueError("Invalid GenerateDecisionsResponse: 'data.answers' must be a list")

    tokens = data.get("tokens")
    if tokens is not None and not isinstance(tokens, dict):
        raise ValueError("Invalid tokens object in GenerateDecisionsResponse")
    tokens_dict = tokens or {}
    in_tok = _token_count(tokens_dict.get("input"), allow_none=True)
    out_tok = _token_count(tokens_dict.get("output"), allow_none=True)

    by_name: Dict[str, Dict[str, Any]] = {}
    q_errors: List[Dict[str, str]] = []
    for ans in answers:
        if isinstance(ans, dict) and "name" in ans and "type" in ans:
            name = str(ans["name"])
            by_name[name] = ans
            if ans.get("type") == "error":
                # Never echo arbitrary upstream text into a benchmark report.
                known = {"should_merge", "should_page", "triage_class", "evidence_sufficiency", "target_slot"}
                q_errors.append({"name": name if name in known else "unknown", "reason": "provider_error"})

    if q_errors:
        raise DecisionQuestionError(q_errors)
    required = {"should_merge": "predicate", "should_page": "predicate",
                "triage_class": "choice", "evidence_sufficiency": "score"}
    if evidence.candidates:
        required["target_slot"] = "choice"
    if len(answers) != len(required) or any(by_name.get(k, {}).get("type") != v for k, v in required.items()):
        raise ValueError("Missing or invalid decision answers")

    cls_ans = by_name["triage_class"]
    chosen_slot = by_name["target_slot"].get("choice") if evidence.candidates else "none"
    return _synthesize_decision_prediction(
        evidence,
        merge_prob=by_name["should_merge"].get("probability"),
        page_prob=by_name["should_page"].get("probability"),
        triage_class=cls_ans.get("choice"),
        cls_conf=cls_ans.get("confidence"),
        sufficiency_score=by_name["evidence_sufficiency"].get("score"),
        chosen_slot=chosen_slot,
        latency_ms=latency_ms,
        merge_threshold=merge_threshold,
        page_threshold=page_threshold,
        confidence_threshold=confidence_threshold,
        critical_failsafe=critical_failsafe,
        replay=replay,
        input_tokens=in_tok,
        output_tokens=out_tok,
        cost_usd=_cost(data),
        question_errors=q_errors,
        metadata={"provider": "opencode", "model_type": "decision", "cost_unknown": "cost" not in data},
    )


def build_typesafe_request(
    model: str,
    evidence: SanitizedEvidence,
    *,
    replay: bool = False,
) -> Dict[str, Any]:
    """Build direct official TypeSafe POST /v1/systemone request body.

    Maps the canonical decision questions to TypeSafe System One schemas:
    - state: JSON object with context and sanitized evidence
    - questions: object keyed by question name
      - predicate -> noul (with {true, false} criteria)
      - choice -> choice (with {value: description} criteria dict)
      - score -> score (with ordered rubric criteria list starting at 0)
    """
    validated_model = validate_typesafe_model(model)
    payload, questions = _build_decision_questions(evidence, replay=replay)
    ts_questions: Dict[str, Dict[str, Any]] = {}
    for q in questions:
        q_name = q["name"]
        if q_name in ts_questions:
            raise ValueError(f"Duplicate TypeSafe question name {q_name!r}")
        q_type = q["type"]
        if q_type == "predicate":
            ts_questions[q_name] = {
                "type": "noul",
                "instructions": q["instructions"],
                "criteria": dict(q["criteria"]),
            }
        elif q_type == "choice":
            criteria_dict: Dict[str, str] = {}
            for ch in q["choices"]:
                val = ch["value"]
                if val in criteria_dict:
                    raise ValueError(f"Duplicate choice key {val!r} in question {q_name!r}")
                criteria_dict[val] = ch["description"]
            ts_questions[q_name] = {
                "type": "choice",
                "instructions": q["instructions"],
                "criteria": criteria_dict,
            }
        elif q_type == "score":
            ts_questions[q_name] = {
                "type": "score",
                "instructions": q["instructions"],
                "criteria": [f"{lvl['label']}: {lvl['description']}" for lvl in q["levels"]],
            }
        else:
            raise ValueError(f"Unsupported question type {q_type!r}")

    return {
        "model": validated_model,
        "state": {
            "context": _DECISION_CONTEXT,
            "evidence": payload,
        },
        "questions": ts_questions,
    }


def _parse_typesafe_usage(response_body: Dict[str, Any]) -> Tuple[int, int, float]:
    """Validate TypeSafe usage payload and compute conservative input-token USD cost estimate."""
    if not isinstance(response_body, dict):
        raise ValueError("Invalid TypeSafe response: expected JSON object")
    usage = response_body.get("usage")
    if not isinstance(usage, dict):
        raise ValueError("Invalid TypeSafe response: missing 'usage' object")
    input_tokens = _token_count(usage.get("input_tokens"))
    output_tokens = _token_count(usage.get("output_tokens"))
    return input_tokens, output_tokens, _estimate_typesafe_cost_usd(input_tokens)


def _validate_probability_map(value: Any) -> None:
    if value is None:
        return
    if not isinstance(value, dict) or not value:
        raise ValueError("Invalid probabilities map")
    for prob in value.values():
        _probability(prob)


def parse_typesafe_response(
    response_body: Dict[str, Any],
    evidence: SanitizedEvidence,
    *,
    latency_ms: float,
    requested_model: str = "",
    merge_threshold: float = 0.65,
    page_threshold: float = 0.50,
    confidence_threshold: float = 0.55,
    critical_failsafe: bool = True,
    replay: bool = False,
) -> DecisionPrediction:
    """Strictly parse and validate an official TypeSafe POST /v1/systemone response."""
    if not isinstance(response_body, dict):
        raise ValueError("Invalid TypeSafe response: expected JSON object")
    resolved_model = response_body.get("model")
    if not isinstance(resolved_model, str) or resolved_model not in TYPESAFE_FIXED_MODELS:
        raise ValueError("Unknown TypeSafe response model")
    if requested_model in TYPESAFE_FIXED_MODELS and requested_model != resolved_model:
        raise ValueError("TypeSafe response did not match the pinned model")

    input_tokens, output_tokens, cost_usd = _parse_typesafe_usage(response_body)
    answers = response_body.get("answers")
    if not isinstance(answers, dict):
        raise ValueError("Invalid TypeSafe response: 'answers' must be an object")

    required: Dict[str, str] = {
        "should_merge": "noul",
        "should_page": "noul",
        "triage_class": "choice",
        "evidence_sufficiency": "score",
    }
    if evidence.candidates:
        required["target_slot"] = "choice"

    if set(answers.keys()) != set(required.keys()):
        raise ValueError("Missing or unexpected TypeSafe decision answers")

    for name, expected_type in required.items():
        ans = answers.get(name)
        if not isinstance(ans, dict) or ans.get("type") != expected_type:
            raise ValueError(f"Invalid TypeSafe answer type for {name!r}")

    cls_ans = answers["triage_class"]
    _validate_probability_map(cls_ans.get("probabilities"))

    score_ans = answers["evidence_sufficiency"]
    if "confidence" in score_ans and score_ans["confidence"] is not None:
        _probability(score_ans["confidence"])
    _validate_probability_map(score_ans.get("probabilities"))

    if evidence.candidates:
        slot_ans = answers["target_slot"]
        _probability(slot_ans.get("confidence"))
        _validate_probability_map(slot_ans.get("probabilities"))
        chosen_slot = slot_ans.get("choice")
    else:
        chosen_slot = "none"

    return _synthesize_decision_prediction(
        evidence,
        merge_prob=answers["should_merge"].get("noul"),
        page_prob=answers["should_page"].get("noul"),
        triage_class=cls_ans.get("choice"),
        cls_conf=cls_ans.get("confidence"),
        sufficiency_score=score_ans.get("score"),
        chosen_slot=chosen_slot,
        latency_ms=latency_ms,
        merge_threshold=merge_threshold,
        page_threshold=page_threshold,
        confidence_threshold=confidence_threshold,
        critical_failsafe=critical_failsafe,
        replay=replay,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cost_usd=cost_usd,
        metadata={
            "provider": "typesafe",
            "requested_model": requested_model or resolved_model,
            "resolved_model": resolved_model,
            "cost_estimate_basis": "standard_rate_0.042_per_1m_input_tokens_conservative",
            "cost_estimate_note": TYPESAFE_BILLING_NOTE,
        },
    )


class OpenCodeDecisionsAdapter(_FallbackMixin, DecisionAdapter):
    """Pluggable OpenCode V2 decision (/generate/decisions) & chat (/generate/text) adapter."""

    def __init__(
        self,
        model: str = "opencode/jev-1.13-free",
        *,
        model_type: str = "decision",
        base_url: str = "",
        use_cli: bool = False,
        allow_network: bool = False,
        timeout_s: float = 5.0,
        max_requests: int = 20,
        max_cost_usd: float = 0.10,
        auth_token: Optional[str] = None,
        fallback_adapter: Optional[DecisionAdapter] = None,
        enable_fallback: bool = True,
        merge_threshold: float = 0.65,
        page_threshold: float = 0.50,
        confidence_threshold: float = 0.55,
        name: Optional[str] = None,
    ) -> None:
        if model_type not in ("decision", "chat"):
            raise ValueError(f"Invalid model_type {model_type!r}: expected 'decision' or 'chat'")
        self.model_type = model_type
        self.model_ref = parse_model_ref(model)
        self.model_str = format_model_ref(self.model_ref)
        default_name = f"opencode-chat:{self.model_str}" if self.model_type == "chat" else f"opencode:{self.model_str}"
        self.name = _validate_adapter_name(name, default_name)
        self.base_url = (base_url or "").rstrip("/")
        self.use_cli = use_cli
        if use_cli and self.base_url:
            raise ValueError("Choose the OpenCode CLI or a server URL")
        self._auth_token = auth_token
        if self.base_url:
            parsed = urllib.parse.urlparse(self.base_url)
            if (parsed.scheme not in ("http", "https") or not parsed.hostname
                    or parsed.username is not None or parsed.query or parsed.fragment):
                raise ValueError("Invalid OpenCode base URL")
            if self._auth_token and parsed.scheme == "http" and not _is_loopback_url(self.base_url):
                raise ValueError(
                    "Refusing insecure plaintext http:// non-loopback OpenCode URL when credentials are configured."
                )
        self.allow_network = allow_network
        self.timeout_s = _finite_float(timeout_s, "timeout_s", min_value=0.1, max_value=60.0)
        self.max_requests = max(0, int(max_requests))
        self.max_cost_usd = _finite_float(max_cost_usd, "max_cost_usd", min_value=0.0)
        self.enable_fallback = enable_fallback
        self.fallback_adapter = fallback_adapter if fallback_adapter is not None else DeterministicBaselineAdapter()
        self.merge_threshold = merge_threshold
        self.page_threshold = page_threshold
        self.confidence_threshold = confidence_threshold
        self._opener = _build_safe_opener(disable_proxies=True)
        self.requests_used = 0
        self.spent_cost_usd = 0.0

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        if not _allows_remote_provider(case):
            return self._fallback_or_error(
                case,
                error_code="real_data_blocked",
                error_message="Refused to send non-synthetic/replay data to remote provider.",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if not self.allow_network:
            return self._fallback_or_error(
                case,
                error_code="network_disabled",
                error_message="Outbound networking disabled (pass --allow-network to enable).",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if not self.base_url and not self.use_cli:
            return self._fallback_or_error(
                case,
                error_code="invalid_config",
                error_message="OpenCode base_url is not configured.",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if self.requests_used >= self.max_requests or self.spent_cost_usd >= self.max_cost_usd:
            return self._fallback_or_error(
                case,
                error_code="budget_exceeded",
                error_message=f"Budget exhausted (reqs={self.requests_used}/{self.max_requests}, cost=${self.spent_cost_usd:.4f}/${self.max_cost_usd:.4f}).",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        is_replay = case.origin == CaseOrigin.REPLAY_SYNTHETIC
        if self.model_type == "chat":
            request = build_chat_request(self.model_ref, case.evidence, replay=is_replay)
            path = "/api/experimental/generate/text"
        else:
            request = build_opencode_decisions_request(self.model_ref, case.evidence, replay=is_replay)
            path = "/api/experimental/generate/decisions"

        raw_bytes = json.dumps(request, separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self._auth_token:
            headers["Authorization"] = f"Bearer {self._auth_token}"
        self.requests_used += 1

        cost = 0.0
        try:
            if self.use_cli:
                # The CLI resolves credentials for the current service. Only
                # synthetic, allowlisted evidence may reach its command line.
                proc = subprocess.run(
                    ["opencode", "api", "POST", path, "--data", raw_bytes.decode()],
                    capture_output=True, timeout=self.timeout_s, check=True,
                )
                parsed = json.loads(proc.stdout, object_pairs_hook=_strict_object_pairs)
            else:
                req = urllib.request.Request(self.base_url + path, data=raw_bytes, headers=headers, method="POST")
                with self._opener.open(req, timeout=self.timeout_s) as resp:
                    parsed = json.loads(_read_response(resp, start + self.timeout_s), object_pairs_hook=_strict_object_pairs)
            if not isinstance(parsed, dict) or not isinstance(parsed.get("data"), dict):
                raise ValueError("Missing 'data' object in OpenCode response")
            cost = _cost(parsed["data"])
            self.spent_cost_usd += cost
            if self.model_type == "chat":
                return parse_opencode_chat_response(
                    parsed,
                    case.evidence,
                    latency_ms=(time.perf_counter() - start) * 1000.0,
                    merge_threshold=self.merge_threshold,
                    page_threshold=self.page_threshold,
                    confidence_threshold=self.confidence_threshold,
                    replay=is_replay,
                )
            return parse_opencode_decisions_response(
                parsed,
                case.evidence,
                latency_ms=(time.perf_counter() - start) * 1000.0,
                merge_threshold=self.merge_threshold,
                page_threshold=self.page_threshold,
                confidence_threshold=self.confidence_threshold,
                replay=is_replay,
            )
        except (TimeoutError, socket.timeout, subprocess.TimeoutExpired) as exc:
            return self._fallback_or_error(
                case, error_code="timeout", error_message=f"Timed out after {self.timeout_s:.2f}s ({type(exc).__name__})",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except (subprocess.CalledProcessError, FileNotFoundError) as exc:
            try:
                details = json.loads(getattr(exc, "stdout", None) or "{}")
            except (ValueError, RecursionError):
                details = {}
            limited = isinstance(details, dict) and details.get("reason") == "rate_limit"
            return self._fallback_or_error(
                case, error_code="rate_limit" if limited else "cli_error",
                error_message="OpenCode provider rate limit reached" if limited else "OpenCode CLI failed or unavailable",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.HTTPError as exc:
            code = exc.code
            exc.close()
            err_code = "redirect_blocked" if 300 <= code < 400 else f"http_{code}"
            endpoint_label = "text" if self.model_type == "chat" else "decisions"
            return self._fallback_or_error(
                case, error_code=err_code, error_message=f"HTTP {code} from OpenCode {endpoint_label} endpoint",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.URLError as exc:
            code = "timeout" if isinstance(exc.reason, (TimeoutError, socket.timeout)) else "transport_error"
            return self._fallback_or_error(
                case, error_code=code, error_message=f"Transport error: {type(exc.reason).__name__}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except (OSError, http.client.HTTPException):
            return self._fallback_or_error(
                case, error_code="transport_error", error_message="OpenCode connection failed",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except DecisionQuestionError as exc:
            pred = self._fallback_or_error(
                case, error_code="question_error", error_message=str(exc),
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
            pred.question_errors = list(exc.question_errors)
            pred.cost_usd += cost
            return pred
        except Exception as exc:
            pred = self._fallback_or_error(
                case, error_code="parse_error", error_message=f"Invalid provider response ({type(exc).__name__})",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
            pred.cost_usd += cost
            return pred


class _KeyFileError(RuntimeError):
    """Raised when a bearer key file cannot be loaded safely (never carries secret contents)."""


def _load_bearer_key_from_file(key_file: str) -> str:
    """Lazily read a bearer token from a file path (supporting ~ and Kubernetes Secret symlinks).

    Never includes file contents or secret material in raised exceptions.
    """
    try:
        expanded = os.path.expanduser(key_file)
        st = os.stat(expanded)  # Follows symlinks (including K8s ..data mounts)
        if not stat.S_ISREG(st.st_mode):
            raise _KeyFileError("TypeSafe bearer key file must resolve to a regular file")
        with open(expanded, "rb") as fh:
            raw = fh.read(_MAX_KEY_FILE_BYTES + 1)
        if len(raw) > _MAX_KEY_FILE_BYTES:
            raise _KeyFileError("TypeSafe bearer key file exceeds maximum permitted size")
        token = raw.decode("utf-8").strip()
    except _KeyFileError:
        raise
    except (OSError, UnicodeDecodeError):
        raise _KeyFileError("TypeSafe bearer key file could not be read") from None

    if not token or _has_forbidden_chars(token):
        raise _KeyFileError("TypeSafe bearer key file is empty or contains invalid characters")
    return token


class TypeSafeDecisionsAdapter(_FallbackMixin, DecisionAdapter):
    """Direct official TypeSafe System One adapter (https://api.typesafe.ai/v1/systemone only).

    Security & billing properties:
    - Hardcoded exclusively to https://api.typesafe.ai/v1/systemone (no custom base URL).
    - Reads bearer token lazily per permitted request from `key_file` (supports `~` and mounted
      Kubernetes Secret symlinks for live rotation). Never reads env tokens, never passes tokens
      on CLI arguments, and never exposes key contents in errors, logs, or repr.
    - Disables environment proxies and blocks all HTTP redirects.
    - Blocks all non-synthetic and history data before ever touching the key file or network.
    - Estimates spend conservatively at USD $0.042 per million input tokens (output tokens free)
      and enforces strict usage validation + request/cost budgets.
    """

    endpoint_url: str = TYPESAFE_SYSTEMONE_URL

    def __init__(
        self,
        model: str,
        *,
        key_file: str,
        allow_network: bool = False,
        timeout_s: float = 5.0,
        max_requests: int = 20,
        max_cost_usd: float = 0.1,
        enable_fallback: bool = True,
        fallback_adapter: Optional[DecisionAdapter] = None,
        merge_threshold: float = 0.65,
        page_threshold: float = 0.50,
        confidence_threshold: float = 0.55,
        name: Optional[str] = None,
    ) -> None:
        self.model = validate_typesafe_model(model)
        key_path = os.fspath(key_file) if isinstance(key_file, os.PathLike) else key_file
        if (
            not isinstance(key_path, str)
            or not key_path.strip()
            or "\x00" in key_path
            or "\n" in key_path
            or "\r" in key_path
        ):
            raise ValueError("TypeSafeDecisionsAdapter requires a non-empty key_file path")
        self._key_file = key_path.strip()
        self.name = _validate_adapter_name(name, f"typesafe:{self.model}")
        self.allow_network = bool(allow_network)
        self.timeout_s = _finite_float(timeout_s, "timeout_s", min_value=0.1, max_value=60.0)
        self.max_requests = max(0, int(max_requests))
        self.max_cost_usd = _finite_float(max_cost_usd, "max_cost_usd", min_value=0.0)
        self.enable_fallback = enable_fallback
        self.fallback_adapter = fallback_adapter if fallback_adapter is not None else DeterministicBaselineAdapter()
        self.merge_threshold = merge_threshold
        self.page_threshold = page_threshold
        self.confidence_threshold = confidence_threshold
        self._opener = _build_safe_opener(disable_proxies=True)
        self.requests_used = 0
        self.spent_cost_usd = 0.0

    def __repr__(self) -> str:
        return (
            f"TypeSafeDecisionsAdapter(model={self.model!r}, allow_network={self.allow_network!r}, "
            f"max_requests={self.max_requests!r}, max_cost_usd={self.max_cost_usd!r})"
        )

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        if not _allows_remote_provider(case):
            return self._fallback_or_error(
                case,
                error_code="real_data_blocked",
                error_message="Refused to send non-synthetic/replay data to remote provider.",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if not self.allow_network:
            return self._fallback_or_error(
                case,
                error_code="network_disabled",
                error_message="Outbound networking disabled (pass --allow-network to enable).",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if self.requests_used >= self.max_requests or self.spent_cost_usd >= self.max_cost_usd:
            return self._fallback_or_error(
                case,
                error_code="budget_exceeded",
                error_message=(
                    f"Budget exhausted (reqs={self.requests_used}/{self.max_requests}, "
                    f"cost=${self.spent_cost_usd:.4f}/${self.max_cost_usd:.4f})."
                ),
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        is_replay = case.origin == CaseOrigin.REPLAY_SYNTHETIC
        request_body = build_typesafe_request(self.model, case.evidence, replay=is_replay)
        raw_bytes = json.dumps(request_body, separators=(",", ":")).encode("utf-8")
        # Reserve one input token per byte before sending. Keep the reservation
        # on ambiguous failures: the provider may already have billed the call.
        reservation = _estimate_typesafe_cost_usd(len(raw_bytes))
        if self.spent_cost_usd + reservation > self.max_cost_usd:
            return self._fallback_or_error(
                case, error_code="budget_exceeded", error_message="Insufficient remaining TypeSafe budget",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        try:
            bearer_token = _load_bearer_key_from_file(self._key_file)
        except _KeyFileError:
            return self._fallback_or_error(
                case,
                error_code="auth_config_error",
                error_message="Failed to load TypeSafe API key file.",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )

        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {bearer_token}",
        }
        self.requests_used += 1
        self.spent_cost_usd += reservation

        cost = 0.0
        in_tok = 0
        out_tok = 0
        try:
            req = urllib.request.Request(
                TYPESAFE_SYSTEMONE_URL,
                data=raw_bytes,
                headers=headers,
                method="POST",
            )
            with self._opener.open(req, timeout=self.timeout_s) as resp:
                parsed = json.loads(_read_response(resp, start + self.timeout_s), object_pairs_hook=_strict_object_pairs)

            in_tok, out_tok, cost = _parse_typesafe_usage(parsed)
            self.spent_cost_usd += cost - reservation
            return parse_typesafe_response(
                parsed,
                case.evidence,
                latency_ms=(time.perf_counter() - start) * 1000.0,
                requested_model=self.model,
                merge_threshold=self.merge_threshold,
                page_threshold=self.page_threshold,
                confidence_threshold=self.confidence_threshold,
                replay=is_replay,
            )
        except (TimeoutError, socket.timeout) as exc:
            return self._fallback_or_error(
                case,
                error_code="timeout",
                error_message=f"TypeSafe request timed out after {self.timeout_s:.2f}s ({type(exc).__name__})",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.HTTPError as exc:
            code = exc.code
            exc.close()
            err_code = "redirect_blocked" if 300 <= code < 400 else f"http_{code}"
            return self._fallback_or_error(
                case,
                error_code=err_code,
                error_message=f"HTTP {code} from TypeSafe API",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.URLError as exc:
            code = "timeout" if isinstance(exc.reason, (TimeoutError, socket.timeout)) else "transport_error"
            return self._fallback_or_error(
                case,
                error_code=code,
                error_message=f"TypeSafe transport error: {type(exc.reason).__name__}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except (OSError, http.client.HTTPException):
            return self._fallback_or_error(
                case, error_code="transport_error", error_message="TypeSafe connection failed",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except Exception as exc:
            pred = self._fallback_or_error(
                case,
                error_code="parse_error",
                error_message=f"Invalid TypeSafe response ({type(exc).__name__})",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
            pred.cost_usd += cost
            pred.input_tokens += in_tok
            pred.output_tokens += out_tok
            return pred
        finally:
            headers.clear()
            bearer_token = ""


def _parse_local_prediction(data: Dict[str, Any], evidence: SanitizedEvidence, latency_ms: float) -> DecisionPrediction:
    if isinstance(data.get("data"), dict) and isinstance(data["data"].get("answers"), list):
        return parse_opencode_decisions_response(data, evidence, latency_ms=latency_ms)
    action = DecisionAction(str(data["action"]))
    page = PageDecision(str(data["page_decision"]))
    cls = Classification(str(data["classification"]))
    valid_slots = {c.slot for c in evidence.candidates}
    raw_slot = data.get("target_slot")
    if action == DecisionAction.MERGE_EXISTING:
        if raw_slot not in valid_slots:
            raise ValueError("Merge requires a valid target slot")
    elif raw_slot is not None:
        raise ValueError("Only a merge may select a target slot")
    return DecisionPrediction(
        action=action,
        target_slot=raw_slot,
        page_decision=page,
        classification=cls,
        confidence=_probability(data.get("confidence", 0.5)),
        merge_probability=_probability(data["merge_probability"]) if data.get("merge_probability") is not None else None,
        page_probability=_probability(data["page_probability"]) if data.get("page_probability") is not None else None,
        latency_ms=latency_ms,
        abstained=bool(data.get("abstained", action == DecisionAction.ABSTAIN)),
    )


class LocalHttpAdapter(_FallbackMixin, DecisionAdapter):
    """Loopback-only HTTP adapter with proxies and redirects strictly disabled."""

    def __init__(
        self,
        url: str,
        *,
        name: str = "local-http",
        allow_private: bool = False,
        allow_network: bool = False,
        timeout_s: float = 5.0,
        max_requests: int = 50,
        fallback_adapter: Optional[DecisionAdapter] = None,
        enable_fallback: bool = True,
    ) -> None:
        self.name = name
        self.url = (url or "").strip()
        self.allow_private = allow_private
        if not _is_loopback_url(self.url):
            raise ValueError(f"LocalHttpAdapter only permits loopback URLs (127.0.0.1/localhost/::1); got {url!r}")
        self.allow_network = allow_network
        self.timeout_s = max(0.1, min(60.0, float(timeout_s)))
        self.max_requests = max(0, int(max_requests))
        self.enable_fallback = enable_fallback
        self.fallback_adapter = fallback_adapter if fallback_adapter is not None else DeterministicBaselineAdapter()
        self._opener = _build_safe_opener(disable_proxies=True)
        self.requests_used = 0

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        if not case.allow_remote_provider and not self.allow_private:
            return self._fallback_or_error(case, error_code="real_data_blocked",
                                           error_message="Requires --allow-private-local", latency_ms=0)
        if not self.allow_network:
            return self._fallback_or_error(
                case, error_code="network_disabled", error_message="Local HTTP calls require --allow-network opt-in.",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        if self.requests_used >= self.max_requests:
            return self._fallback_or_error(
                case, error_code="budget_exceeded", error_message=f"Local HTTP budget exhausted ({self.requests_used}/{self.max_requests}).",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        payload = case.evidence.to_payload()
        assert_clean_model_payload(payload)
        req = urllib.request.Request(
            self.url,
            data=json.dumps({"evidence": payload}, separators=(",", ":")).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method="POST",
        )
        self.requests_used += 1
        try:
            with self._opener.open(req, timeout=self.timeout_s) as resp:
                raw = resp.read(1_048_577)
                if len(raw) > 1_048_576:
                    raise ValueError("Local response exceeds 1 MiB")
                body = json.loads(raw)
            return _parse_local_prediction(body, case.evidence, (time.perf_counter() - start) * 1000.0)
        except (TimeoutError, socket.timeout):
            return self._fallback_or_error(
                case, error_code="timeout", error_message=f"Local HTTP timed out after {self.timeout_s:.2f}s",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.HTTPError as exc:
            code = exc.code
            exc.close()
            err_code = "redirect_blocked" if 300 <= code < 400 else f"http_{code}"
            return self._fallback_or_error(
                case, error_code=err_code, error_message=f"Local HTTP returned {code}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except urllib.error.URLError as exc:
            code = "timeout" if isinstance(exc.reason, (TimeoutError, socket.timeout)) else "transport_error"
            return self._fallback_or_error(
                case, error_code=code, error_message=f"Local HTTP error: {type(exc.reason).__name__}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except Exception as exc:
            return self._fallback_or_error(
                case, error_code="parse_error", error_message=f"{type(exc).__name__}: {exc}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )


class LocalCommandAdapter(_FallbackMixin, DecisionAdapter):
    """Offline local model adapter over JSON stdin/stdout with scrubbed subprocess environment."""

    def __init__(
        self,
        command: str | Sequence[str],
        *,
        name: str = "local-cmd",
        allow_private: bool = False,
        timeout_s: float = 5.0,
        max_requests: int = 50,
        fallback_adapter: Optional[DecisionAdapter] = None,
        enable_fallback: bool = True,
    ) -> None:
        self.name = name
        self.argv = shlex.split(command) if isinstance(command, str) else list(command)
        self.allow_private = allow_private
        if not self.argv:
            raise ValueError("LocalCommandAdapter requires a non-empty command")
        self.timeout_s = max(0.1, min(60.0, float(timeout_s)))
        self.max_requests = max(0, int(max_requests))
        self.enable_fallback = enable_fallback
        self.fallback_adapter = fallback_adapter if fallback_adapter is not None else DeterministicBaselineAdapter()
        self.requests_used = 0

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        if not case.allow_remote_provider and not self.allow_private:
            return self._fallback_or_error(case, error_code="real_data_blocked",
                                           error_message="Requires --allow-private-local", latency_ms=0)
        if self.requests_used >= self.max_requests:
            return self._fallback_or_error(
                case, error_code="budget_exceeded", error_message=f"Local command budget exhausted ({self.requests_used}/{self.max_requests}).",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        payload = case.evidence.to_payload()
        assert_clean_model_payload(payload)
        self.requests_used += 1
        try:
            proc = subprocess.run(
                self.argv,
                input=json.dumps({"evidence": payload}, separators=(",", ":")),
                text=True,
                capture_output=True,
                timeout=self.timeout_s,
                env=_minimal_subprocess_env(),
                check=False,
            )
            elapsed = (time.perf_counter() - start) * 1000.0
            if proc.returncode != 0:
                return self._fallback_or_error(
                    case, error_code=f"exit_{proc.returncode}", error_message=f"Local command exited {proc.returncode}",
                    latency_ms=elapsed,
                )
            return _parse_local_prediction(json.loads(proc.stdout), case.evidence, elapsed)
        except subprocess.TimeoutExpired:
            return self._fallback_or_error(
                case, error_code="timeout", error_message=f"Local command timed out after {self.timeout_s:.2f}s",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
        except Exception as exc:
            return self._fallback_or_error(
                case, error_code="parse_error", error_message=f"{type(exc).__name__}: {exc}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )


class CallableLocalAdapter(_FallbackMixin, DecisionAdapter):
    """In-process Python callable adapter (plugins & tests)."""

    def __init__(
        self,
        name: str,
        fn: Callable[[SanitizedEvidence], Dict[str, Any]],
        *,
        fallback_adapter: Optional[DecisionAdapter] = None,
        enable_fallback: bool = True,
    ) -> None:
        self.name = name
        self._fn = fn
        self.fallback_adapter = fallback_adapter if fallback_adapter is not None else DeterministicBaselineAdapter()
        self.enable_fallback = enable_fallback

    def decide(self, case: DecisionCase) -> DecisionPrediction:
        start = time.perf_counter()
        assert_clean_model_payload(case.evidence.to_payload())
        try:
            return _parse_local_prediction(self._fn(case.evidence), case.evidence, (time.perf_counter() - start) * 1000.0)
        except Exception as exc:
            return self._fallback_or_error(
                case, error_code="callable_error", error_message=f"{type(exc).__name__}: {exc}",
                latency_ms=(time.perf_counter() - start) * 1000.0,
            )
