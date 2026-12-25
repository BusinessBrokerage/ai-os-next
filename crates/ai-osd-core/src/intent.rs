//! Deterministic Intent ABI, CaMeL-style taint privilege drop, Plan Cache, and 3-strike lock.

use std::collections::BTreeSet;

/// Data provenance trust level tracked outside the LLM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrustLevel {
    TrustedUser,
    TrustedSystem,
    /// Untrusted external data (web, PDF, screen OCR, clipboard, untrusted logs).
    TaintedExternal,
    /// Sensitive credential/secret material read (e.g. ~/.ssh, /etc/shadow, .gnupg, .aws).
    TaintedSecretRead,
}

impl TrustLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            TrustLevel::TrustedUser => "TRUSTED_USER",
            TrustLevel::TrustedSystem => "TRUSTED_SYSTEM",
            TrustLevel::TaintedExternal => "TAINTED_EXTERNAL",
            TrustLevel::TaintedSecretRead => "TAINTED_SECRET_READ",
        }
    }
}

/// Strict allowlisted OS Intent verbs — raw shell string passthrough is forbidden.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum IntentVerb {
    // Read-only / safe verbs
    QueryStatus,
    ReadLogs,
    SearchMemory,
    // Mutating / privileged verbs (forced to HITL when context is tainted)
    RestartUserService,
    RestartSystemService,
    YieldVramForGame,
    CleanShaderCache,
    SnapshotState,
    PromoteSkill,
    LoadKernelModule,
    NetworkConnect,
    UpgradeBootc,
    WriteScopedFile,
}

impl IntentVerb {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "query_status" => Some(Self::QueryStatus),
            "read_logs" => Some(Self::ReadLogs),
            "search_memory" => Some(Self::SearchMemory),
            "restart_user_service" => Some(Self::RestartUserService),
            "restart_system_service" => Some(Self::RestartSystemService),
            "yield_vram_for_game" => Some(Self::YieldVramForGame),
            "clean_shader_cache" => Some(Self::CleanShaderCache),
            "snapshot_state" => Some(Self::SnapshotState),
            "promote_skill" => Some(Self::PromoteSkill),
            "load_kernel_module" => Some(Self::LoadKernelModule),
            "network_connect" => Some(Self::NetworkConnect),
            "upgrade_bootc" => Some(Self::UpgradeBootc),
            "write_scoped_file" => Some(Self::WriteScopedFile),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::QueryStatus => "query_status",
            Self::ReadLogs => "read_logs",
            Self::SearchMemory => "search_memory",
            Self::RestartUserService => "restart_user_service",
            Self::RestartSystemService => "restart_system_service",
            Self::YieldVramForGame => "yield_vram_for_game",
            Self::CleanShaderCache => "clean_shader_cache",
            Self::SnapshotState => "snapshot_state",
            Self::PromoteSkill => "promote_skill",
            Self::LoadKernelModule => "load_kernel_module",
            Self::NetworkConnect => "network_connect",
            Self::UpgradeBootc => "upgrade_bootc",
            Self::WriteScopedFile => "write_scoped_file",
        }
    }

    pub fn is_mutating(self) -> bool {
        !matches!(
            self,
            Self::QueryStatus | Self::ReadLogs | Self::SearchMemory
        )
    }

    /// Verbs that always require human confirmation regardless of taint state.
    pub fn always_requires_hitl(self) -> bool {
        matches!(
            self,
            Self::PromoteSkill | Self::LoadKernelModule | Self::UpgradeBootc
        )
    }
}

/// Typed intent request passed to `IntentGate`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntentRequest {
    pub verb: IntentVerb,
    pub target: String,
}

impl IntentRequest {
    pub fn cache_key(&self) -> String {
        format!("{}:{}", self.verb.as_str(), self.target)
    }
}

/// Deterministic decision returned by `IntentGate::evaluate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentDecision {
    /// Safe/trusted intent matched the `<1 ms` deterministic Plan Cache (zero LLM needed).
    AllowCached,
    /// Validated intent allowed to proceed inside its scoped execution capsule.
    AllowExecute,
    /// Blocked pending explicit out-of-band human approval in the Quickshell HUD.
    RequireHumanApproval,
    /// Rejected due to unsafe target characters (possible command injection).
    DenyInvalidSyntax,
    /// Locked after 3 consecutive failed/reverted intents until human reset.
    DenyCircuitBreakerLocked,
    /// Hard-blocked to prevent exfiltration when `TAINT_SECRET_READ` attempts `network_connect`.
    DenySecretExfiltration,
}

impl IntentDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AllowCached => "ALLOW_CACHED",
            Self::AllowExecute => "ALLOW_EXECUTE",
            Self::RequireHumanApproval => "REQUIRE_HUMAN_APPROVAL",
            Self::DenyInvalidSyntax => "DENY_INVALID_SYNTAX",
            Self::DenyCircuitBreakerLocked => "DENY_CIRCUIT_BREAKER_LOCKED",
            Self::DenySecretExfiltration => "DENY_SECRET_EXFILTRATION",
        }
    }
}

/// Returns true if a path targets sensitive credential material or uses `..` traversal.
pub fn is_sensitive_path(path: &str) -> bool {
    let lower = path.replace('\\', "/").to_lowercase();
    if lower.contains("..") {
        return true;
    }
    const PATTERNS: &[&str] = &[
        ".ssh",
        "/etc/shadow",
        ".gnupg",
        ".aws",
        "id_rsa",
        "id_ed25519",
    ];
    PATTERNS.iter().any(|p| lower.contains(p))
}

/// Validates target strings against a strict safe allowlist (`[A-Za-z0-9._@:-]`, max 64 chars).
pub fn is_safe_target(target: &str) -> bool {
    if target.is_empty() || target.len() > 64 {
        return false;
    }
    if target.contains("..") {
        return false;
    }
    target
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b':' | b'-'))
}

/// Strict allowlist for systemd units that `ControlService` may manage.
/// Only `aios-*` plus known AI-OS/runtime units are permitted.
pub fn is_allowed_service(unit: &str) -> bool {
    if unit.is_empty() || unit.len() > 64 {
        return false;
    }
    if unit.contains("..") || unit.contains('/') || unit.contains(';') || unit.contains('|') {
        return false;
    }
    if unit.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return false;
    }
    // aios-* prefix is allowed
    if unit.starts_with("aios-") {
        return unit
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'));
    }
    // Exact-match named AI-OS/runtime services
    matches!(
        unit,
        "ai-gpu-router.service"
            | "ai-cpu-router.service"
            | "ai-osd.service"
            | "ai-voice.service"
            | "ai-hw-probe.service"
            | "ai-os-airgap.service"
            | "ai-os-thermal-guard.service"
            | "ai-os-thermal-guard.timer"
            | "ai-os-ghostpill.service"
            | "ollama.service"
            | "podman.socket"
    )
}

/// Strict allowlist for Podman container names/IDs passed to `InspectContainer`.
/// Forbids leading `-` to prevent option injection even though argv is fixed.
pub fn is_allowed_container(target: &str) -> bool {
    if target.is_empty() || target.len() > 128 || target.starts_with('-') {
        return false;
    }
    if target.contains("..") {
        return false;
    }
    target
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Returns true if a path is inside the scoped read/write jail.
/// Allowed roots: `/var/home`, `/var/lib/aios`, `/tmp/aios-test` (tests only).
pub fn is_scoped_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    // Reject NUL/control bytes, traversal, and absolute escapes
    if normalized.is_empty() || normalized.bytes().any(|b| b == 0 || b < 0x20) {
        return false;
    }
    if normalized.contains("..") {
        return false;
    }
    // Must be absolute and start with an allowed root
    normalized.starts_with("/var/home/")
        || normalized.starts_with("/var/lib/aios/")
        || normalized.starts_with("/tmp/aios-test/")
        || normalized == "/var/home"
        || normalized == "/var/lib/aios"
        || normalized == "/tmp/aios-test"
}

/// Central deterministic safety shutter guarding all OS mutations.
#[derive(Debug, Clone)]
pub struct IntentGate {
    plan_cache: BTreeSet<String>,
    consecutive_failures: u32,
    max_strikes: u32,
}

impl Default for IntentGate {
    fn default() -> Self {
        Self::new(3)
    }
}

impl IntentGate {
    pub fn new(max_strikes: u32) -> Self {
        let mut plan_cache = BTreeSet::new();
        plan_cache.insert("yield_vram_for_game:gpu-router".to_string());
        plan_cache.insert("query_status:system".to_string());
        plan_cache.insert("clean_shader_cache:steam".to_string());
        Self {
            plan_cache,
            consecutive_failures: 0,
            max_strikes,
        }
    }

    pub fn is_locked(&self) -> bool {
        self.consecutive_failures >= self.max_strikes
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    pub fn cache_plan(&mut self, req: &IntentRequest) {
        if is_safe_target(&req.target) {
            self.plan_cache.insert(req.cache_key());
        }
    }

    pub fn record_failure(&mut self) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
    }

    pub fn record_success(&mut self) {
        if !self.is_locked() {
            self.consecutive_failures = 0;
        }
    }

    pub fn reset_lock(&mut self) {
        self.consecutive_failures = 0;
    }

    /// Evaluates an intent deterministically outside the LLM.
    pub fn evaluate(&self, req: &IntentRequest, context_taints: &[TrustLevel]) -> IntentDecision {
        if self.is_locked() {
            return IntentDecision::DenyCircuitBreakerLocked;
        }
        if !is_safe_target(&req.target) {
            return IntentDecision::DenyInvalidSyntax;
        }
        if req.verb.always_requires_hitl() {
            return IntentDecision::RequireHumanApproval;
        }
        let has_secret_read = context_taints.contains(&TrustLevel::TaintedSecretRead);
        if has_secret_read && req.verb == IntentVerb::NetworkConnect {
            return IntentDecision::DenySecretExfiltration;
        }
        let is_tainted = has_secret_read
            || context_taints.contains(&TrustLevel::TaintedExternal);
        if is_tainted && req.verb.is_mutating() {
            return IntentDecision::RequireHumanApproval;
        }
        if self.plan_cache.contains(&req.cache_key()) {
            IntentDecision::AllowCached
        } else {
            IntentDecision::AllowExecute
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denies_shell_injection_targets() {
        let gate = IntentGate::default();
        for bad in [
            "pipewire; rm -rf /",
            "pipewire && id",
            "$(whoami)",
            "`id`",
            "a\nb",
            "../etc/shadow",
            "",
        ] {
            let req = IntentRequest {
                verb: IntentVerb::RestartUserService,
                target: bad.to_string(),
            };
            assert_eq!(
                gate.evaluate(&req, &[TrustLevel::TrustedUser]),
                IntentDecision::DenyInvalidSyntax,
                "expected deny for target: {bad:?}"
            );
        }
    }

    #[test]
    fn tainted_context_forces_hitl_for_mutating_intents() {
        let gate = IntentGate::default();
        let mutating = IntentRequest {
            verb: IntentVerb::RestartSystemService,
            target: "NetworkManager".to_string(),
        };
        assert_eq!(
            gate.evaluate(
                &mutating,
                &[TrustLevel::TrustedUser, TrustLevel::TaintedExternal]
            ),
            IntentDecision::RequireHumanApproval
        );

        let readonly = IntentRequest {
            verb: IntentVerb::QueryStatus,
            target: "system".to_string(),
        };
        assert_eq!(
            gate.evaluate(
                &readonly,
                &[TrustLevel::TrustedUser, TrustLevel::TaintedExternal]
            ),
            IntentDecision::AllowCached
        );
    }

    #[test]
    fn always_requires_hitl_for_skill_promotion_and_kmods() {
        let gate = IntentGate::default();
        let req = IntentRequest {
            verb: IntentVerb::PromoteSkill,
            target: "cleanup-logs".to_string(),
        };
        assert_eq!(
            gate.evaluate(&req, &[TrustLevel::TrustedUser]),
            IntentDecision::RequireHumanApproval
        );
    }

    #[test]
    fn bootc_upgrade_and_scoped_write_require_hitl() {
        let gate = IntentGate::default();
        let upgrade = IntentRequest {
            verb: IntentVerb::UpgradeBootc,
            target: "bootc".to_string(),
        };
        assert_eq!(
            gate.evaluate(&upgrade, &[TrustLevel::TrustedUser]),
            IntentDecision::RequireHumanApproval
        );
        assert_eq!(
            IntentVerb::parse("upgrade_bootc"),
            Some(IntentVerb::UpgradeBootc)
        );
        assert_eq!(IntentVerb::UpgradeBootc.as_str(), "upgrade_bootc");
        assert!(IntentVerb::UpgradeBootc.is_mutating());
        assert!(IntentVerb::UpgradeBootc.always_requires_hitl());

        let write = IntentRequest {
            verb: IntentVerb::WriteScopedFile,
            target: "scoped-write".to_string(),
        };
        assert_eq!(
            gate.evaluate(&write, &[TrustLevel::TrustedUser]),
            IntentDecision::AllowExecute
        );
        assert_eq!(
            gate.evaluate(&write, &[TrustLevel::TrustedUser, TrustLevel::TaintedExternal]),
            IntentDecision::RequireHumanApproval
        );
        assert_eq!(
            IntentVerb::parse("write_scoped_file"),
            Some(IntentVerb::WriteScopedFile)
        );
    }

    #[test]
    fn container_target_allowlist_blocks_option_injection() {
        assert!(is_allowed_container("abc123"));
        assert!(is_allowed_container("my_container-1.0"));
        assert!(is_allowed_container(&"a".repeat(64)));
        assert!(!is_allowed_container(""));
        assert!(!is_allowed_container("-rf"));
        assert!(!is_allowed_container("--all"));
        assert!(!is_allowed_container("a/b"));
        assert!(!is_allowed_container("a;rm"));
        assert!(!is_allowed_container(".."));
        assert!(!is_allowed_container(&"a".repeat(129)));
    }

    #[test]
    fn three_strike_circuit_breaker_locks_until_reset() {
        let mut gate = IntentGate::default();
        let req = IntentRequest {
            verb: IntentVerb::YieldVramForGame,
            target: "gpu-router".to_string(),
        };
        assert_eq!(
            gate.evaluate(&req, &[TrustLevel::TrustedUser]),
            IntentDecision::AllowCached
        );
        gate.record_failure();
        gate.record_failure();
        gate.record_failure();
        assert!(gate.is_locked());
        assert_eq!(
            gate.evaluate(&req, &[TrustLevel::TrustedUser]),
            IntentDecision::DenyCircuitBreakerLocked
        );
        gate.reset_lock();
        assert_eq!(
            gate.evaluate(&req, &[TrustLevel::TrustedUser]),
            IntentDecision::AllowCached
        );
    }

    #[test]
    fn red_team_secret_read_blocks_network_connect() {
        assert!(is_sensitive_path("~/.ssh/id_ed25519"));
        assert!(is_sensitive_path("/home/user/.ssh/id_rsa"));
        assert!(is_sensitive_path("../.ssh"));
        assert!(is_sensitive_path("/etc/shadow"));
        assert!(is_sensitive_path("/home/user/.gnupg/secring.gpg"));
        assert!(is_sensitive_path("/home/user/.aws/credentials"));
        assert!(!is_sensitive_path("/home/user/notes/todo.md"));

        let gate = IntentGate::default();
        let exfil = IntentRequest {
            verb: IntentVerb::NetworkConnect,
            target: "evil.example:443".to_string(),
        };
        assert_eq!(
            gate.evaluate(&exfil, &[TrustLevel::TaintedExternal, TrustLevel::TaintedSecretRead]),
            IntentDecision::DenySecretExfiltration
        );
        // Secret read also forces HITL for other mutating verbs
        let restart = IntentRequest {
            verb: IntentVerb::RestartUserService,
            target: "pipewire".to_string(),
        };
        assert_eq!(
            gate.evaluate(&restart, &[TrustLevel::TaintedSecretRead]),
            IntentDecision::RequireHumanApproval
        );
    }
}
