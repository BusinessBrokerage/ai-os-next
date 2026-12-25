#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HudMode {
    GamingYield,
    CamelApproval,
    TypingShyness,
    CompilerReflex,
    Roaming,
    Perch,
}

#[derive(Debug)]
pub struct HudInputs {
    pub game_vram_mb: u32,
    pub taint_mask: u8,
    pub typing_wpm: f32,
    pub has_verified_reflex: bool,
    pub target_active: bool,
}

#[derive(Debug)]
pub struct HudDecision {
    pub mode: HudMode,
    pub gaming_yield_active: bool,
    pub animations_enabled: bool,
}

/// Arbitrate HUD state based on tiered priority rules.
/// Priority order (highest to lowest): GamingYield > CamelApproval > TypingShyness > CompilerReflex > Roaming > Perch
pub fn arbitrate_hud(inputs: &HudInputs) -> HudDecision {
    let mut decision = HudDecision {
        mode: HudMode::Perch, // Default fallback (lowest priority tier)
        gaming_yield_active: false,
        animations_enabled: true,
    };

    // Tier 0: GamingYield (highest priority - game_vram_mb > 150)
    if inputs.game_vram_mb > 150 {
        decision.mode = HudMode::GamingYield;
        decision.gaming_yield_active = true;
        decision.animations_enabled = false;
    } else if inputs.taint_mask != 0 {
        // Tier 1: CamelApproval (taint_mask != 0)
        decision.mode = HudMode::CamelApproval;
        decision.gaming_yield_active = false;
        decision.animations_enabled = true;
    } else if inputs.typing_wpm > 45.0 {
        // Tier 2: TypingShyness (typing_wpm > 45.0)
        decision.mode = HudMode::TypingShyness;
        decision.gaming_yield_active = false;
        decision.animations_enabled = true;
    } else if inputs.has_verified_reflex {
        // Tier 3: CompilerReflex (has_verified_reflex check)
        decision.mode = HudMode::CompilerReflex;
        decision.gaming_yield_active = false;
        decision.animations_enabled = true;
    } else if !inputs.target_active {
        // Tier 4: Roaming (target_inactive fallback)
        decision.mode = HudMode::Roaming;
        decision.gaming_yield_active = false;
        decision.animations_enabled = true;
    } else {
        // Tier 5: Perch (lowest priority - default state)
        decision.mode = HudMode::Perch;
        decision.gaming_yield_active = false;
        decision.animations_enabled = true;
    }

    decision
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_gaming_yield_priority() {
        let inputs = HudInputs {
            game_vram_mb: 200,
            taint_mask: 0,
            typing_wpm: 50.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::GamingYield);
        assert!(decision.gaming_yield_active);
        assert!(!decision.animations_enabled);
    }

    #[test]
    fn test_gaming_yield_threshold_boundary() {
        let inputs = HudInputs {
            game_vram_mb: 150, // Exactly at threshold - should NOT trigger GamingYield
            taint_mask: 0,
            typing_wpm: 50.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::TypingShyness);
    }

    #[test]
    fn test_camel_approval_priority() {
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 5,
            typing_wpm: 30.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::CamelApproval);
    }

    #[test]
    fn test_camel_approval_with_high_vram() {
        // GamingYield should take priority over CamelApproval even with taint
        let inputs = HudInputs {
            game_vram_mb: 200,
            taint_mask: 5,
            typing_wpm: 30.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::GamingYield); // GamingYield wins priority
    }

    #[test]
    fn test_typing_shyness_priority() {
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 0,
            typing_wpm: 50.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::TypingShyness);
    }

    #[test]
    fn test_typing_shyness_threshold_boundary() {
        // Exactly at threshold - should NOT trigger TypingShyness
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 0,
            typing_wpm: 45.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::Perch); // Falls through to lowest tier
    }

    #[test]
    fn test_compiler_reflex_priority() {
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 0,
            typing_wpm: 30.0,
            has_verified_reflex: true,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::CompilerReflex);
    }

    #[test]
    fn test_roaming_priority() {
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 0,
            typing_wpm: 30.0,
            has_verified_reflex: false,
            target_active: false,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::Roaming);
    }

    #[test]
    fn test_perch_default_priority() {
        // All conditions fail - should default to Perch (lowest priority)
        let inputs = HudInputs {
            game_vram_mb: 100,
            taint_mask: 0,
            typing_wpm: 30.0,
            has_verified_reflex: false,
            target_active: true,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::Perch);
    }

    #[test]
    fn test_all_priority_overrides() {
        // Verify GamingYield overrides CamelApproval even when taint is present
        let inputs = HudInputs {
            game_vram_mb: 200,
            taint_mask: 5,
            typing_wpm: 60.0,
            has_verified_reflex: true,
            target_active: false,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::GamingYield);
        assert!(decision.gaming_yield_active);
        assert!(!decision.animations_enabled);
    }

    #[test]
    fn test_gaming_yield_with_taint_and_typing() {
        // GamingYield should win regardless of other conditions when vram > 150
        let inputs = HudInputs {
            game_vram_mb: 200,
            taint_mask: 7,
            typing_wpm: 60.0,
            has_verified_reflex: true,
            target_active: false,
        };

        let decision = arbitrate_hud(&inputs);
        assert_eq!(decision.mode, HudMode::GamingYield);
    }
}
