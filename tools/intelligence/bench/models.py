"""Typed domain models for the Triage offline decision benchmark."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple


class DecisionAction(str, Enum):
    MERGE_EXISTING = "merge_existing"
    NEW_GROUP = "new_group"
    ABSTAIN = "abstain"


class PageDecision(str, Enum):
    PAGE_NOW = "page_now"
    SUPPRESS_OR_DIGEST = "suppress_or_digest"
    ABSTAIN = "abstain"


class Classification(str, Enum):
    SAME_INCIDENT = "same_incident"
    SHARED_CAUSE_DISTINCT_IMPACT = "shared_cause_distinct_impact"
    INDEPENDENT_INCIDENT = "independent_incident"
    UNCERTAIN = "uncertain"


class ControlCategory(str, Enum):
    TRUE_MERGE_SAME_INCIDENT = "true_merge_same_incident"
    SHARED_CAUSE_DIFFERENT_IMPACT_TEAM = "shared_cause_different_impact_team"
    INDEPENDENT_CRITICAL = "independent_critical"
    UNCERTAIN_EVIDENCE = "uncertain_evidence"
    LOW_SEVERITY_NOISE = "low_severity_noise"
    REPLAY_DERIVED = "replay_derived"


class CaseOrigin(str, Enum):
    SYNTHETIC_TRAIN = "synthetic_train"
    SYNTHETIC_EVAL = "synthetic_eval"
    REPLAY_SYNTHETIC = "replay_synthetic"
    REPLAY_UNKNOWN = "replay_unknown"


class TruthBasis(str, Enum):
    VERIFIED_GROUND_TRUTH = "verified_ground_truth"
    REPLAY_AGREEMENT = "replay_agreement"


@dataclass(frozen=True)
class SanitizedAlert:
    """Identifier-free, label-free, arrival-time representation of an incoming alert."""

    severity: str
    service: str
    team: str
    impact_scope: str
    symptom_family: str
    resource_class: str
    node_role: str
    title_abstract: str
    shared_dependency_hint: str = ""
    evidence_quality: str = "clear"  # clear | partial | conflicting | sparse

    def to_payload(self) -> Dict[str, Any]:
        return {
            "severity": self.severity,
            "service": self.service,
            "team": self.team,
            "impact_scope": self.impact_scope,
            "symptom_family": self.symptom_family,
            "resource_class": self.resource_class,
            "node_role": self.node_role,
            "title_abstract": self.title_abstract,
            "shared_dependency_hint": self.shared_dependency_hint,
            "evidence_quality": self.evidence_quality,
        }


@dataclass(frozen=True)
class SanitizedCandidateGroup:
    """Identifier-free, label-free causal-prefix candidate group."""

    slot: str
    severity: str
    service: str
    team: str
    impact_scope: str
    symptom_family: str
    resource_class: str
    node_role: str
    title_abstract: str
    age_seconds: int
    already_paged: bool
    shared_dependency_hint: str = ""

    def to_payload(self) -> Dict[str, Any]:
        return {
            "slot": self.slot,
            "severity": self.severity,
            "service": self.service,
            "team": self.team,
            "impact_scope": self.impact_scope,
            "symptom_family": self.symptom_family,
            "resource_class": self.resource_class,
            "node_role": self.node_role,
            "title_abstract": self.title_abstract,
            "age_seconds": self.age_seconds,
            "already_paged": self.already_paged,
            "shared_dependency_hint": self.shared_dependency_hint,
        }


@dataclass(frozen=True)
class SanitizedEvidence:
    """Complete model input: strictly free of raw payloads, real IDs, and labels."""

    alert: SanitizedAlert
    candidates: Tuple[SanitizedCandidateGroup, ...]
    time_window_seconds: int = 300
    notes: str = ""

    def to_payload(self) -> Dict[str, Any]:
        return {
            "alert": self.alert.to_payload(),
            "candidates": [c.to_payload() for c in self.candidates],
            "time_window_seconds": self.time_window_seconds,
            "notes": self.notes,
        }


@dataclass(frozen=True)
class GroundTruth:
    """Evaluation-only target (verified synthetic truth or simulated replay reference)."""

    expected_action: DecisionAction
    expected_target_slot: Optional[str]
    expected_page: PageDecision
    expected_classification: Classification
    is_critical_page_required: bool = False
    allow_abstain: bool = False
    basis: TruthBasis = TruthBasis.VERIFIED_GROUND_TRUTH


@dataclass(frozen=True)
class DecisionCase:
    """One benchmark case pairing sanitized model input with eval-only target."""

    case_id: str
    scenario: str
    control_category: ControlCategory
    origin: CaseOrigin
    evidence: SanitizedEvidence
    truth: GroundTruth
    fingerprint: str = ""

    @property
    def allow_remote_provider(self) -> bool:
        """Only explicitly synthetic cases may ever be sent to remote providers."""
        return self.origin in (CaseOrigin.SYNTHETIC_EVAL, CaseOrigin.REPLAY_SYNTHETIC)


@dataclass
class DecisionPrediction:
    """Structured output returned by a decision adapter for one case."""

    action: DecisionAction
    target_slot: Optional[str]
    page_decision: PageDecision
    classification: Classification
    confidence: float
    latency_ms: float
    merge_probability: Optional[float] = None
    page_probability: Optional[float] = None
    abstained: bool = False
    fallback_used: bool = False
    fallback_reason: Optional[str] = None
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    input_tokens: int = 0
    output_tokens: int = 0
    cost_usd: float = 0.0
    question_errors: List[Dict[str, str]] = field(default_factory=list)
    metadata: Dict[str, Any] = field(default_factory=dict)
