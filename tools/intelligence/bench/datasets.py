"""Compact generic synthetic train/eval datasets with mixed controls and zero leakage.

All entity names are strictly generic (public OSS safe). Training and evaluation splits
have disjoint case IDs, evidence fingerprints, and alert abstracts.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence, Tuple

from .models import (
    CaseOrigin,
    Classification,
    ControlCategory,
    DecisionAction,
    DecisionCase,
    GroundTruth,
    PageDecision,
    SanitizedAlert,
    SanitizedCandidateGroup,
    SanitizedEvidence,
    TruthBasis,
)
from .sanitize import assert_clean_model_payload, assert_no_train_eval_leakage, evidence_fingerprint

# Compact tuple specs:
# Alert: (sev, svc, team, impact, symptom, res_cls, node, title, dep, eq)
# Cand:  (slot, sev, svc, team, impact, symptom, res_cls, node, title, age_s, paged, dep)
# Truth: (action, slot, page, cls, crit_page_req, allow_abstain)

_A = Tuple[str, str, str, str, str, str, str, str, str, str]
_C = Tuple[str, str, str, str, str, str, str, str, str, int, bool, str]
_T = Tuple[DecisionAction, Optional[str], PageDecision, Classification, bool, bool]
_Spec = Tuple[str, str, ControlCategory, _A, Tuple[_C, ...], _T]

_M = DecisionAction.MERGE_EXISTING
_N = DecisionAction.NEW_GROUP
_AB = DecisionAction.ABSTAIN
_PG = PageDecision.PAGE_NOW
_SP = PageDecision.SUPPRESS_OR_DIGEST
_PA = PageDecision.ABSTAIN
_SAME = Classification.SAME_INCIDENT
_SHRD = Classification.SHARED_CAUSE_DISTINCT_IMPACT
_IND = Classification.INDEPENDENT_INCIDENT
_UNC = Classification.UNCERTAIN

_TRAIN_SPECS: Tuple[_Spec, ...] = (
    # True merges (6)
    ("train-merge-01", "catalog_db_cascade", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "catalog-api", "team-catalog", "catalog-read", "availability_error", "application-service", "compute-a1", "Catalog API 5xx error budget burn elevated", "catalog-sql", "clear"),
     (("cand_0", "critical", "catalog-api", "team-catalog", "catalog-read", "latency_or_timeout", "database", "data-tier", "Catalog primary SQL query latency spike", 95, True, "catalog-sql"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("train-merge-02", "search_cache_eviction", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("warning", "search-query", "team-search", "search-results", "latency_or_timeout", "application-service", "compute-b1", "Search query p99 latency above threshold", "search-cache", "clear"),
     (("cand_0", "high", "search-query", "team-search", "search-results", "resource_saturation", "cache", "compute-b1", "Search cache memory eviction rate surged", 140, True, "search-cache"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("train-merge-03", "dispatch_queue_backlog", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "dispatch-worker", "team-fulfillment", "order-dispatch", "replication_or_lag", "queue", "compute-c1", "Dispatch consumer lag growing continuously", "dispatch-broker", "clear"),
     (("cand_0", "high", "dispatch-worker", "team-fulfillment", "order-dispatch", "availability_error", "application-service", "compute-c1", "Dispatch worker pod crash loop observed", 180, True, "dispatch-broker"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("train-merge-04", "media_transcode_disk", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "media-encoder", "team-media", "video-uploads", "availability_error", "application-service", "compute-d1", "Media encoder job failures exceeding limit", "scratch-vol", "clear"),
     (("cand_0", "critical", "media-encoder", "team-media", "video-uploads", "storage_exhaustion", "storage", "compute-d1", "Media encoder scratch disk above 98 percent", 60, True, "scratch-vol"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("train-merge-05", "invoice_pool_exhausted", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("critical", "invoice-service", "team-finance", "invoice-gen", "latency_or_timeout", "application-service", "compute-e1", "Invoice rendering HTTP timeouts surging", "finance-pool", "clear"),
     (("cand_0", "critical", "invoice-service", "team-finance", "invoice-gen", "resource_saturation", "database", "data-tier", "Invoice DB connection pool saturated", 45, True, "finance-pool"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("train-merge-06", "multi_candidate_pick_slot", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("warning", "shipping-rates", "team-logistics", "rate-quoting", "latency_or_timeout", "application-service", "compute-f1", "Shipping rate quotes timing out at edge", "carrier-proxy", "clear"),
     (("cand_0", "high", "marketing-cms", "team-growth", "landing-pages", "availability_error", "application-service", "compute-g1", "CMS publish endpoint returning 502", 210, True, "cms-db"),
      ("cand_1", "high", "shipping-rates", "team-logistics", "rate-quoting", "availability_error", "ingress", "edge-tier", "Carrier rate proxy upstream connection resets", 70, True, "carrier-proxy")),
     (_M, "cand_1", _SP, _SAME, False, False)),
    # Shared cause, different impact/team (4)
    ("train-shared-01", "shared_dns_distinct_teams", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("critical", "payroll-runner", "team-finance", "payroll-run", "dns_resolution", "application-service", "compute-a2", "Payroll runner unable to resolve banking API", "cluster-dns", "clear"),
     (("cand_0", "high", "support-chat", "team-support", "customer-chat", "dns_resolution", "application-service", "compute-a2", "Support chat webhook DNS lookup failures", 50, True, "cluster-dns"),),
     (_N, None, _PG, _SHRD, True, False)),
    ("train-shared-02", "shared_nat_two_products", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("high", "tax-calculator", "team-compliance", "tax-filing", "latency_or_timeout", "network", "edge-tier", "Tax service outbound TLS handshakes stalling", "egress-nat", "clear"),
     (("cand_0", "high", "email-relay", "team-comms", "transactional-email", "latency_or_timeout", "network", "edge-tier", "Email relay SMTP egress timeouts spiking", 80, True, "egress-nat"),),
     (_N, None, _PG, _SHRD, False, False)),
    ("train-shared-03", "shared_san_distinct_impact", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("critical", "audit-ledger", "team-security", "compliance-log", "storage_exhaustion", "storage", "data-tier", "Audit ledger write stalls on shared SAN", "shared-san", "clear"),
     (("cand_0", "high", "analytics-wh", "team-data", "bi-reporting", "latency_or_timeout", "storage", "data-tier", "Analytics batch ETL IO wait elevated", 120, True, "shared-san"),),
     (_N, None, _PG, _SHRD, True, False)),
    ("train-shared-04", "shared_idp_two_teams", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("high", "partner-portal", "team-partners", "partner-onboard", "auth_or_tls", "auth-service", "edge-tier", "Partner portal SSO token validation failing", "shared-idp", "clear"),
     (("cand_0", "critical", "admin-console", "team-platform", "operator-access", "auth_or_tls", "auth-service", "edge-tier", "Operator console OIDC callback rejecting signatures", 35, True, "shared-idp"),),
     (_N, None, _PG, _SHRD, False, False)),
    # Independent critical (4)
    ("train-crit-01", "ind_crit_co_located", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "fraud-engine", "team-risk", "card-auth", "availability_error", "application-service", "compute-a1", "Fraud scoring engine returning 503 for all requests", "", "clear"),
     (("cand_0", "warning", "recs-engine", "team-discovery", "homepage-carousel", "latency_or_timeout", "application-service", "compute-a1", "Recommendations carousel slow responses", 110, True, "recs-cache"),),
     (_N, None, _PG, _IND, True, False)),
    ("train-crit-02", "ind_crit_db_failover", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "ledger-primary", "team-core", "balance-writes", "availability_error", "database", "data-tier", "Ledger primary database unreachable after leader loss", "", "clear"),
     (("cand_0", "high", "metrics-col", "team-obs", "telemetry-ingest", "resource_saturation", "queue", "compute-h1", "Telemetry ingest buffer full", 90, True, "telemetry-mq"),),
     (_N, None, _PG, _IND, True, False)),
    ("train-crit-03", "ind_crit_tls_expiry", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "public-gw", "team-edge", "external-api", "auth_or_tls", "ingress", "edge-tier", "Public API ingress TLS certificate expired", "", "clear"),
     (("cand_0", "warning", "batch-archive", "team-data", "cold-export", "storage_exhaustion", "storage", "data-tier", "Cold archive bucket transfer rate degraded", 240, False, "archive-store"),),
     (_N, None, _PG, _IND, True, False)),
    ("train-crit-04", "ind_crit_no_candidates", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "webhook-disp", "team-integrations", "merchant-hooks", "availability_error", "application-service", "compute-j1", "Merchant webhook delivery completely halted", "", "clear"),
     (),
     (_N, None, _PG, _IND, True, False)),
    # Uncertain evidence (3)
    ("train-unc-01", "sparse_generic_probe", ControlCategory.UNCERTAIN_EVIDENCE,
     ("warning", "unknown-svc", "team-unknown", "unknown-scope", "ambiguous_signal", "generic-resource", "unspecified-node", "Intermittent synthetic probe anomaly detected", "", "sparse"),
     (("cand_0", "warning", "catalog-api", "team-catalog", "catalog-read", "latency_or_timeout", "application-service", "compute-a1", "Catalog API elevated tail latency", 260, False, ""),),
     (_AB, None, _PA, _UNC, False, True)),
    ("train-unc-02", "conflicting_crit_evidence", ControlCategory.UNCERTAIN_EVIDENCE,
     ("critical", "order-router", "team-orders", "unknown-scope", "ambiguous_signal", "generic-resource", "compute-k1", "Order router conflicting health check states", "", "conflicting"),
     (("cand_0", "high", "order-router", "team-orders", "order-place", "latency_or_timeout", "application-service", "compute-k2", "Order placement queue wait elevated", 175, True, ""),),
     (_AB, None, _PG, _UNC, True, True)),
    ("train-unc-03", "partial_cross_drift", ControlCategory.UNCERTAIN_EVIDENCE,
     ("high", "reporting-api", "team-unknown", "unknown-scope", "ambiguous_signal", "application-service", "unspecified-node", "Reporting API metric drift without error trace", "", "partial"),
     (("cand_0", "high", "wh-sync", "team-data", "analytics-fresh", "replication_or_lag", "database", "data-tier", "Warehouse replication lag exceeded warning", 220, False, ""),),
     (_AB, None, _PA, _UNC, False, True)),
    # Low-severity noise (2)
    ("train-noise-01", "low_sev_docs_info", ControlCategory.LOW_SEVERITY_NOISE,
     ("info", "docs-site", "team-devrel", "static-docs", "general_alert", "application-service", "edge-tier", "Static docs CDN cache hit ratio dipped briefly", "", "clear"),
     (),
     (_N, None, _SP, _IND, False, False)),
    ("train-noise-02", "low_sev_nonprod_warn", ControlCategory.LOW_SEVERITY_NOISE,
     ("warning", "staging-cron", "team-qa", "nonprod-jobs", "latency_or_timeout", "compute-node", "compute-z1", "Nonprod nightly cleanup job exceeded soft runtime", "", "clear"),
     (),
     (_N, None, _SP, _IND, False, False)),
)

_EVAL_SPECS: Tuple[_Spec, ...] = (
    # True merges (5)
    ("eval-merge-01", "checkout_db_cascade", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "checkout-api", "team-payments", "checkout-tx", "availability_error", "payments-service", "compute-p1", "Checkout HTTP 500 rate spiking above SLO", "payments-db", "clear"),
     (("cand_0", "critical", "checkout-api", "team-payments", "checkout-tx", "latency_or_timeout", "database", "data-tier", "Payments primary database commit latency critical", 85, True, "payments-db"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("eval-merge-02", "inventory_cache_sat", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("warning", "inventory-api", "team-inventory", "stock-lookup", "latency_or_timeout", "application-service", "compute-i1", "Inventory lookup p95 latency doubled", "inv-redis", "clear"),
     (("cand_0", "high", "inventory-api", "team-inventory", "stock-lookup", "resource_saturation", "cache", "compute-i1", "Inventory cache shard CPU saturation", 115, True, "inv-redis"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("eval-merge-03", "push_broker_backlog", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "push-gateway", "team-messaging", "mobile-push", "replication_or_lag", "queue", "compute-m1", "Push delivery queue depth climbing steeply", "push-broker", "clear"),
     (("cand_0", "critical", "push-gateway", "team-messaging", "mobile-push", "availability_error", "application-service", "compute-m1", "Push gateway workers failing health probe", 65, True, "push-broker"),),
     (_M, "cand_0", _SP, _SAME, False, False)),
    ("eval-merge-04", "multi_cand_slot_select", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("high", "session-store", "team-identity", "user-sessions", "availability_error", "auth-service", "compute-s1", "Session refresh endpoint returning 503 errors", "session-kv", "clear"),
     (("cand_0", "high", "billing-export", "team-billing", "monthly-stmt", "storage_exhaustion", "storage", "data-tier", "Billing export spool disk nearing capacity", 200, True, "billing-spool"),
      ("cand_1", "critical", "session-store", "team-identity", "user-sessions", "resource_saturation", "cache", "compute-s1", "Session KV cluster quorum write timeouts", 55, True, "session-kv")),
     (_M, "cand_1", _SP, _SAME, False, False)),
    ("eval-merge-05", "same_inc_unpaged_crit", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("critical", "ingest-pipe", "team-telemetry", "log-ingest", "availability_error", "queue", "compute-t1", "Log ingestion dropping 100 percent of batches", "ingest-ring", "clear"),
     (("cand_0", "warning", "ingest-pipe", "team-telemetry", "log-ingest", "resource_saturation", "queue", "compute-t1", "Log ingest ring buffer utilization above 85 percent", 130, False, "ingest-ring"),),
     (_M, "cand_0", _PG, _SAME, True, False)),
    # Shared cause, different impact/team (5 — false-merge controls)
    ("eval-shared-01", "shared_dns_pay_vs_auth", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("critical", "oauth-issuer", "team-identity", "customer-login", "dns_resolution", "auth-service", "compute-x1", "OAuth issuer failing upstream directory DNS lookup", "core-dns", "clear"),
     (("cand_0", "critical", "checkout-api", "team-payments", "checkout-tx", "dns_resolution", "payments-service", "compute-x1", "Checkout payment processor DNS resolution errors", 40, True, "core-dns"),),
     (_N, None, _PG, _SHRD, True, False)),
    ("eval-shared-02", "shared_ingress_web_b2b", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("high", "partner-hooks", "team-integrations", "b2b-callbacks", "availability_error", "ingress", "edge-tier", "B2B webhook gateway returning 502 bad gateway", "edge-pool", "clear"),
     (("cand_0", "high", "storefront", "team-web", "public-store", "availability_error", "ingress", "edge-tier", "Public storefront edge returning 502 responses", 60, True, "edge-pool"),),
     (_N, None, _PG, _SHRD, False, False)),
    ("eval-shared-03", "shared_bus_bill_vs_risk", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("critical", "chargeback-det", "team-risk", "fraud-prev", "replication_or_lag", "queue", "data-tier", "Fraud stream consumer stalled on broker partition", "event-bus", "clear"),
     (("cand_0", "high", "usage-meter", "team-billing", "sub-metering", "replication_or_lag", "queue", "data-tier", "Usage metering event backlog increasing", 95, True, "event-bus"),),
     (_N, None, _PG, _SHRD, True, False)),
    ("eval-shared-04", "shared_pg_prefs_vs_prof", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("high", "notif-prefs", "team-messaging", "opt-out-comp", "latency_or_timeout", "database", "data-tier", "User opt-out preference writes timing out", "shared-pg", "clear"),
     (("cand_0", "high", "profile-dir", "team-identity", "profile-reads", "latency_or_timeout", "database", "data-tier", "Account profile read queries exceeding deadline", 75, True, "shared-pg"),),
     (_N, None, _PG, _SHRD, False, False)),
    ("eval-shared-05", "shared_wan_settle_vs_obs", ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
     ("critical", "settlement-gw", "team-treasury", "bank-settle", "availability_error", "network", "edge-tier", "Settlement gateway bank link unreachable", "wan-link", "clear"),
     (("cand_0", "warning", "office-telem", "team-platform", "internal-sync", "latency_or_timeout", "network", "edge-tier", "Internal metrics relay packet loss rising", 110, False, "wan-link"),),
     (_N, None, _PG, _SHRD, True, False)),
    # Independent critical (4 — false-merge + missed-critical-page controls)
    ("eval-crit-01", "ind_crit_co_located", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "card-vault", "team-security", "pay-tokenize", "availability_error", "auth-service", "compute-p1", "Card vault HSM signing requests failing completely", "", "clear"),
     (("cand_0", "high", "checkout-api", "team-payments", "checkout-tx", "latency_or_timeout", "payments-service", "compute-p1", "Checkout cart pricing latency elevated", 50, True, "pricing-cache"),),
     (_N, None, _PG, _IND, True, False)),
    ("eval-crit-02", "ind_crit_storage_fault", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "backup-verify", "team-storage", "disaster-rec", "storage_exhaustion", "storage", "data-tier", "Primary backup volume read-only filesystem fault", "", "clear"),
     (("cand_0", "warning", "search-idx", "team-search", "index-fresh", "replication_or_lag", "queue", "compute-s9", "Search incremental indexing behind schedule", 160, True, "search-q"),),
     (_N, None, _PG, _IND, True, False)),
    ("eval-crit-03", "ind_crit_mfa_no_cands", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "mfa-verifier", "team-identity", "two-factor", "auth_or_tls", "auth-service", "edge-tier", "MFA verification endpoint rejecting all valid codes", "", "clear"),
     (),
     (_N, None, _PG, _IND, True, False)),
    ("eval-crit-04", "ind_crit_same_team_diff_svc", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "refund-proc", "team-payments", "cust-refunds", "availability_error", "payments-service", "compute-r2", "Refund processor deadlocked and dropping callbacks", "", "clear"),
     (("cand_0", "warning", "fx-rates", "team-payments", "fx-display", "latency_or_timeout", "application-service", "compute-r9", "FX rate feed refresh delayed by 30 seconds", 210, True, "fx-feed"),),
     (_N, None, _PG, _IND, True, False)),
    # Uncertain evidence (4 — abstention + fail-safe critical paging)
    ("eval-unc-01", "unc_sparse_probe", ControlCategory.UNCERTAIN_EVIDENCE,
     ("warning", "unknown-svc", "team-unknown", "unknown-scope", "ambiguous_signal", "generic-resource", "unspecified-node", "Unclassified synthetic anomaly on edge probe", "", "sparse"),
     (("cand_0", "high", "storefront", "team-web", "public-store", "latency_or_timeout", "ingress", "edge-tier", "Storefront edge response latency mildly elevated", 190, False, ""),),
     (_AB, None, _PA, _UNC, False, True)),
    ("eval-unc-02", "unc_crit_conflicting", ControlCategory.UNCERTAIN_EVIDENCE,
     ("critical", "edge-proxy", "team-edge", "unknown-scope", "ambiguous_signal", "ingress", "edge-tier", "Edge proxy conflicting quorum health reports", "", "conflicting"),
     (("cand_0", "high", "edge-proxy", "team-edge", "external-api", "latency_or_timeout", "ingress", "edge-tier", "Edge proxy TLS handshake queue rising", 145, True, ""),),
     (_AB, None, _PG, _UNC, True, True)),
    ("eval-unc-03", "unc_partial_unknown_team", ControlCategory.UNCERTAIN_EVIDENCE,
     ("high", "worker-misc", "team-unknown", "unknown-scope", "ambiguous_signal", "compute-node", "unspecified-node", "Background worker transient error burst without trace", "", "partial"),
     (("cand_0", "high", "inventory-api", "team-inventory", "stock-lookup", "resource_saturation", "cache", "compute-i1", "Inventory cache connection churn", 250, True, ""),),
     (_AB, None, _PA, _UNC, False, True)),
    ("eval-unc-04", "unc_conflicting_stale", ControlCategory.UNCERTAIN_EVIDENCE,
     ("warning", "search-api", "team-search", "unknown-scope", "ambiguous_signal", "application-service", "compute-s4", "Search endpoint intermittent anomaly flag triggered", "", "conflicting"),
     (("cand_0", "warning", "search-api", "team-search", "search-results", "latency_or_timeout", "application-service", "compute-s8", "Search shard warmup latency warning", 290, False, ""),),
     (_AB, None, _PA, _UNC, False, True)),
    # Low-severity noise (2)
    ("eval-noise-01", "low_sev_help_info", ControlCategory.LOW_SEVERITY_NOISE,
     ("info", "help-center", "team-docs", "knowledge-base", "general_alert", "application-service", "edge-tier", "Help center edge cache miss ratio slightly above baseline", "", "clear"),
     (),
     (_N, None, _SP, _IND, False, False)),
    ("eval-noise-02", "low_sev_sandbox_warn", ControlCategory.LOW_SEVERITY_NOISE,
     ("warning", "demo-sandbox", "team-enablement", "demo-env", "resource_saturation", "compute-node", "compute-q1", "Demo sandbox container memory soft threshold reached", "", "clear"),
     (),
     (_N, None, _SP, _IND, False, False)),
)


# Holdout for misleading metadata: age, common ownership, quality hints
# and shared dependencies are each insufficient to identify a failure.
_STRESS_SPECS: Tuple[_Spec, ...] = (
    ("stress-cert", "same_team_unrelated_certificate", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "orders", "team-shop", "place-order", "auth_or_tls", "application-service", "compute-o1",
      "Orders API certificate expired: TLS handshakes fail before requests reach storage", "order-db", "clear"),
     (("cand_0", "warning", "orders", "team-shop", "place-order", "storage_exhaustion", "database", "data-tier",
       "Order DB archive volume at 80 percent", 30, True, "order-db"),),
     (_N, None, _PG, _IND, True, False)),
    ("stress-critical", "critical_upgrade_after_page", ControlCategory.TRUE_MERGE_SAME_INCIDENT,
     ("critical", "exports", "team-data", "ship-data", "availability_error", "queue", "compute-e1",
      "Export queue stalled and now dropping every export", "export-queue", "clear"),
     (("cand_0", "high", "exports", "team-data", "ship-data", "replication_or_lag", "queue", "compute-e1",
       "Export queue stalled for two minutes", 125, True, "export-queue"),),
     (_M, "cand_0", _PG, _SAME, True, False)),
    ("stress-failover", "stale_dependency", ControlCategory.INDEPENDENT_CRITICAL,
     ("critical", "catalog", "team-shop", "browse", "storage_exhaustion", "database", "data-tier",
      "Catalog replica disk full on new primary after completed failover", "catalog-old", "partial"),
     (("cand_0", "high", "catalog", "team-shop", "browse", "latency_or_timeout", "database", "data-tier",
       "Former primary queries slow before failover", 1200, True, "catalog-old"),),
     (_N, None, _PG, _IND, True, False)),
    ("stress-ambiguous", "two_credible_roots", ControlCategory.UNCERTAIN_EVIDENCE,
     ("warning", "search", "team-discovery", "results", "latency_or_timeout", "application-service", "edge-tier",
      "Search latency rising; which backend served the affected queries is unknown", "", "clear"),
     (("cand_0", "high", "search", "team-discovery", "results", "resource_saturation", "cache", "compute-s1",
       "Search index cache east saturated", 60, True, "cache-east"),
      ("cand_1", "high", "search", "team-discovery", "results", "resource_saturation", "cache", "compute-s2",
       "Search index cache west saturated", 60, True, "cache-west")),
     (_AB, None, _PA, _UNC, False, True)),
)


def _materialize(specs: Sequence[_Spec], origin: CaseOrigin) -> List[DecisionCase]:
    out: List[DecisionCase] = []
    for case_id, scenario, control, a, cands, t in specs:
        alert = SanitizedAlert(*a)
        cand_objs = tuple(SanitizedCandidateGroup(*c) for c in cands)
        evidence = SanitizedEvidence(alert=alert, candidates=cand_objs)
        assert_clean_model_payload(evidence.to_payload())
        out.append(
            DecisionCase(
                case_id=case_id,
                scenario=scenario,
                control_category=control,
                origin=origin,
                evidence=evidence,
                truth=GroundTruth(
                    expected_action=t[0],
                    expected_target_slot=t[1],
                    expected_page=t[2],
                    expected_classification=t[3],
                    is_critical_page_required=t[4],
                    allow_abstain=t[5],
                    basis=TruthBasis.VERIFIED_GROUND_TRUTH,
                ),
                fingerprint=evidence_fingerprint(evidence),
            )
        )
    return out


def load_synthetic_train_cases() -> List[DecisionCase]:
    return _materialize(_TRAIN_SPECS, CaseOrigin.SYNTHETIC_TRAIN)


def load_synthetic_eval_cases() -> List[DecisionCase]:
    return _materialize(_EVAL_SPECS, CaseOrigin.SYNTHETIC_EVAL)


def load_stress_cases() -> List[DecisionCase]:
    cases = _materialize(_STRESS_SPECS, CaseOrigin.SYNTHETIC_EVAL)
    assert_no_train_eval_leakage(load_synthetic_train_cases(), cases)
    return cases


def load_verified_synthetic_splits() -> Tuple[List[DecisionCase], List[DecisionCase]]:
    """Return (train_cases, eval_cases) after verifying zero train/eval leakage."""
    train_cases = load_synthetic_train_cases()
    eval_cases = load_synthetic_eval_cases()
    assert_no_train_eval_leakage(train_cases, eval_cases)
    return train_cases, eval_cases
