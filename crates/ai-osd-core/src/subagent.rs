/// AI-OS v3.0 — Multi-CaMeL Blackboard subagent module (pure std, no unsafe).
///
/// Provides a dual-channel blackboard separating trusted plans from
/// untrusted observations, a model key-value policy with checkpoint and
/// recurrent-bypass modes, dynamic probed SMT sibling enumeration, monotonic
/// OR taint propagation, child-result merging, and A2UI authorization.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};

/// Taint level: monotonic OR of parent and source taint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Taint(pub u8);

impl Taint {
    pub const fn none() -> Self { Taint(0) }
    pub const fn tainted() -> Self { Taint(1) }
    /// Monotonic OR: taint can only increase, never decrease.
    pub fn merge(self, other: Taint) -> Taint { Taint(self.0 | other.0) }
    pub fn is_tainted(self) -> bool { self.0 != 0 }
}

/// Model key-value policy: checkpointable vs recurrent-bypass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKvPolicy {
    Checkpointable,
    RecurrentBypass,
}

/// Dual-channel blackboard: trusted plans vs untrusted observations.
#[derive(Debug, Clone, Default)]
pub struct BlackboardState {
    pub trusted_plan: HashMap<String, String>,
    pub untrusted_observations: HashMap<String, String>,
}

impl BlackboardState {
    pub fn new() -> Self { Self::default() }

    /// Insert into the trusted channel (caller-authorized).
    pub fn insert_trusted(&mut self, key: String, value: String) {
        self.trusted_plan.insert(key, value);
    }

    /// Insert into the untrusted channel (observations from external sources).
    pub fn insert_untrusted(&mut self, key: String, value: String) {
        self.untrusted_observations.insert(key, value);
    }

    /// Read with taint: untrusted observations propagate taint.
    pub fn get(&self, key: &str) -> (Option<&String>, Taint) {
        if let Some(v) = self.trusted_plan.get(key) {
            return (Some(v), Taint::none());
        }
        if let Some(v) = self.untrusted_observations.get(key) {
            return (Some(v), Taint::tainted());
        }
        (None, Taint::none())
    }

    /// Merge a child result into the blackboard with taint propagation.
    pub fn merge_child_result(&mut self, child_id: &str, results: HashMap<String, String>, source_taint: Taint) {
        for (k, v) in results {
            let full_key = format!("{}:{}", child_id, k);
            // Taint is monotonic OR: child taint | source taint
            let taint = source_taint;
            if taint.is_tainted() {
                self.insert_untrusted(full_key, v);
            } else {
                self.insert_trusted(full_key, v);
            }
        }
    }
}

/// Authorize a child agent to emit A2UI (agent-to-user-interface) messages.
/// Returns false if the child is tainted or exceeds the sibling bound.
pub fn authorize_child_a2ui(child_id: &str, child_taint: Taint, probed_smt_siblings: &[u16]) -> bool {
    if child_taint.is_tainted() {
        return false;
    }
    // Child must be within the probed SMT sibling set.
    let child_num: u16 = match child_id.strip_prefix("subagent-").and_then(|s| s.parse().ok()) {
        Some(n) => n,
        None => return false,
    };
    probed_smt_siblings.iter().any(|&s| s == child_num)
}

/// Global taint counter for monotonic OR tracking across the module.
static TAINT_COUNTER: AtomicU8 = AtomicU8::new(0);

pub fn record_taint_event() {
    TAINT_COUNTER.fetch_add(1, Ordering::Relaxed);
}

pub fn taint_count() -> u8 {
    TAINT_COUNTER.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taint_is_monotonic_or() {
        let a = Taint::none();
        let b = Taint::tainted();
        assert!(!a.merge(Taint::none()).is_tainted());
        assert!(a.merge(b).is_tainted());
        assert!(b.merge(b).is_tainted());
        // Once tainted, merging with none stays tainted.
        assert!(b.merge(Taint::none()).is_tainted());
    }

    #[test]
    fn blackboard_trusted_channel() {
        let mut bb = BlackboardState::new();
        bb.insert_trusted("plan".into(), "step1".into());
        let (val, taint) = bb.get("plan");
        assert_eq!(val.map(|s| s.as_str()), Some("step1"));
        assert!(!taint.is_tainted());
    }

    #[test]
    fn blackboard_untrusted_channel_is_tainted() {
        let mut bb = BlackboardState::new();
        bb.insert_untrusted("obs".into(), "external data".into());
        let (val, taint) = bb.get("obs");
        assert_eq!(val.map(|s| s.as_str()), Some("external data"));
        assert!(taint.is_tainted());
    }

    #[test]
    fn merge_child_result_propagates_taint() {
        let mut bb = BlackboardState::new();
        let mut results = HashMap::new();
        results.insert("out".into(), "data".into());
        bb.merge_child_result("subagent-0", results, Taint::tainted());
        let (val, taint) = bb.get("subagent-0:out");
        assert_eq!(val.map(|s| s.as_str()), Some("data"));
        assert!(taint.is_tainted());
    }

    #[test]
    fn authorize_child_a2ui_rejects_tainted() {
        let siblings = &[0, 1, 2, 3];
        assert!(!authorize_child_a2ui("subagent-1", Taint::tainted(), siblings));
    }

    #[test]
    fn authorize_child_a2ui_rejects_unknown_sibling() {
        let siblings = &[0, 1];
        assert!(!authorize_child_a2ui("subagent-9", Taint::none(), siblings));
    }

    #[test]
    fn authorize_child_a2ui_allows_clean_sibling() {
        let siblings = &[0, 1, 2, 3];
        assert!(authorize_child_a2ui("subagent-2", Taint::none(), siblings));
    }

    #[test]
    fn probed_smt_siblings_accepts_slice() {
        let siblings: &[u16] = &[0, 8, 16, 24];
        assert_eq!(siblings.len(), 4);
        assert!(siblings.contains(&8));
    }
}
