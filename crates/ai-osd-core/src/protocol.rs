//! Typed Varlink-style JSON-RPC protocol contract between `ai-osd` and clients (`ai-ctl`, HUD).

/// Socket path used on Linux production systems.
pub const DEFAULT_SOCKET_PATH: &str = "/run/ai-os/ai-osd.sock";

/// RPC methods exposed by `ai-osd`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcMethod {
    GetStatus,
    ProbeHardware,
    EvaluateIntent,
    YieldVramForGame,
    SelectInferencePlan,
    SystemStatus,
    ControlService,
    ListContainers,
    ScopedReadFile,
    ScopedWriteFile,
    UpgradeBootc,
    InspectContainer,
    HudState,
    HudWatch,
}

impl RpcMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GetStatus => "org.aios.Engine.GetStatus",
            Self::ProbeHardware => "org.aios.Engine.ProbeHardware",
            Self::EvaluateIntent => "org.aios.Engine.EvaluateIntent",
            Self::YieldVramForGame => "org.aios.Engine.YieldVramForGame",
            Self::SelectInferencePlan => "org.aios.Engine.SelectInferencePlan",
            Self::SystemStatus => "org.aios.Engine.SystemStatus",
            Self::ControlService => "org.aios.Engine.ControlService",
            Self::ListContainers => "org.aios.Engine.ListContainers",
            Self::ScopedReadFile => "org.aios.Engine.ScopedReadFile",
            Self::ScopedWriteFile => "org.aios.Engine.ScopedWriteFile",
            Self::UpgradeBootc => "org.aios.Engine.UpgradeBootc",
            Self::InspectContainer => "org.aios.Engine.InspectContainer",
            Self::HudState => "org.aios.Engine.HudState",
            Self::HudWatch => "org.aios.Engine.HudWatch",
        }
    }
}

/// Request priority levels for deterministic preemption.
/// Priority order (highest to lowest): `GameYield` > `InteractiveUser` > `BackgroundIndex`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestPriority {
    GameYield,
    InteractiveUser,
    BackgroundIndex,
}

impl RequestPriority {
    /// Returns true strictly when `incoming` has higher priority than `active`.
    pub fn should_preempt(active: Self, incoming: Self) -> bool {
        incoming.as_priority_level() > active.as_priority_level()
    }

    pub fn as_priority_level(self) -> u8 {
        match self {
            Self::GameYield => 3,
            Self::InteractiveUser => 2,
            Self::BackgroundIndex => 1,
        }
    }
}

/// Typed JSON-RPC request frame emitted by `libaios` clients (`ai-ctl`, HUD, SDK).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcRequest {
    pub method: RpcMethod,
    pub priority: RequestPriority,
    pub payload_json: String,
}

/// Formats a minimal JSON-RPC request envelope.
pub fn format_request_json(req: &RpcRequest) -> String {
    format!(
        "{{\"method\":\"{}\",\"priority\":{},\"params\":{}}}",
        req.method.as_str(),
        req.priority.as_priority_level(),
        req.payload_json
    )
}

/// Formats a minimal JSON-RPC response envelope.
pub fn format_response_json(method: RpcMethod, ok: bool, payload_json: &str) -> String {
    format!(
        "{{\"method\":\"{}\",\"ok\":{},\"result\":{}}}",
        method.as_str(),
        ok,
        payload_json
    )
}

/// Extended HudState schema (backward-compatible camelCase JSON keys).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaintDetail {
    pub bit: u32,
    pub source: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuboMetrics {
    pub energy: f64,
    pub iterations: u32,
    pub solve_time_us: u64,
    pub converged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct A2UiScene {
    pub scene_type: String,
    pub transition_ms: u32,
    pub scene_data: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HudStateResponse {
    pub schema_version: u32,
    pub seq: u64,
    pub timestamp_ms: u64,
    pub gaming_yield_active: bool,
    pub taint_mask: u8,
    pub active_profile: String,
    pub ac_online: bool,
    pub a2ui_scene: A2UiScene,
    pub taint_details: Vec<TaintDetail>,
    pub qubo_metrics: QuboMetrics,
}

impl HudStateResponse {
    pub const SCHEMA_VERSION: u32 = 1;

    pub fn to_json(&self) -> String {
        format!(
            "{{\"schemaVersion\":{},\"seq\":{},\"timestampMs\":{},\"gamingYieldActive\":{},\"taintMask\":{},\"activeProfile\":\"{}\",\"acOnline\":{},\"a2uiScene\":{{\"sceneType\":\"{}\",\"transitionMs\":{},\"sceneData\":\"{}\"}},\"taintDetails\":{},\"quboMetrics\":{{\"energy\":{},\"iterations\":{},\"solveTimeUs\":{},\"converged\":{}}}}}",
            self.schema_version,
            self.seq,
            self.timestamp_ms,
            self.gaming_yield_active,
            self.taint_mask,
            json_escape_str(&self.active_profile),
            self.ac_online,
            json_escape_str(&self.a2ui_scene.scene_type),
            self.a2ui_scene.transition_ms,
            json_escape_str(&self.a2ui_scene.scene_data),
            taint_details_json(&self.taint_details),
            self.qubo_metrics.energy,
            self.qubo_metrics.iterations,
            self.qubo_metrics.solve_time_us,
            self.qubo_metrics.converged
        )
    }
}

fn json_escape_str(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn taint_details_json(details: &[TaintDetail]) -> String {
    if details.is_empty() {
        return "[]".to_string();
    }
    let mut parts = Vec::new();
    for d in details {
        parts.push(format!(
            "{{\"bit\":{},\"source\":\"{}\",\"reason\":\"{}\"}}",
            d.bit,
            json_escape_str(&d.source),
            json_escape_str(&d.reason)
        ));
    }
    format!("[{}]", parts.join(","))
}

/// Extracts the boolean `"ok"` field from a JSON-RPC response envelope.
pub fn parse_response_ok(raw: &str) -> Option<bool> {
    let idx = raw.find("\"ok\"")?;
    let after_key = raw[idx + 4..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    if let Some(rest) = after_colon.strip_prefix("true") {
        if rest.is_empty() || matches!(rest.chars().next(), Some(',' | '}' | ' ' | '\t' | '\r' | '\n')) {
            return Some(true);
        }
    } else if let Some(rest) = after_colon.strip_prefix("false") {
        if rest.is_empty() || matches!(rest.chars().next(), Some(',' | '}' | ' ' | '\t' | '\r' | '\n')) {
            return Some(false);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn higher_priority_preempts_lower_priority() {
        assert!(RequestPriority::should_preempt(
            RequestPriority::BackgroundIndex,
            RequestPriority::InteractiveUser
        ));
        assert!(RequestPriority::should_preempt(
            RequestPriority::BackgroundIndex,
            RequestPriority::GameYield
        ));
        assert!(RequestPriority::should_preempt(
            RequestPriority::InteractiveUser,
            RequestPriority::GameYield
        ));
    }

    #[test]
    fn lower_or_equal_priority_never_preempts() {
        assert!(!RequestPriority::should_preempt(
            RequestPriority::GameYield,
            RequestPriority::InteractiveUser
        ));
        assert!(!RequestPriority::should_preempt(
            RequestPriority::GameYield,
            RequestPriority::BackgroundIndex
        ));
        assert!(!RequestPriority::should_preempt(
            RequestPriority::InteractiveUser,
            RequestPriority::BackgroundIndex
        ));
        assert!(!RequestPriority::should_preempt(
            RequestPriority::GameYield,
            RequestPriority::GameYield
        ));
        assert!(!RequestPriority::should_preempt(
            RequestPriority::InteractiveUser,
            RequestPriority::InteractiveUser
        ));
    }

    #[test]
    fn declares_os_execution_rpc_method_names() {
        assert_eq!(
            RpcMethod::SystemStatus.as_str(),
            "org.aios.Engine.SystemStatus"
        );
        assert_eq!(
            RpcMethod::ControlService.as_str(),
            "org.aios.Engine.ControlService"
        );
        assert_eq!(
            RpcMethod::ListContainers.as_str(),
            "org.aios.Engine.ListContainers"
        );
        assert_eq!(
            RpcMethod::InspectContainer.as_str(),
            "org.aios.Engine.InspectContainer"
        );
        assert_eq!(
            RpcMethod::ScopedReadFile.as_str(),
            "org.aios.Engine.ScopedReadFile"
        );
        assert_eq!(
            RpcMethod::ScopedWriteFile.as_str(),
            "org.aios.Engine.ScopedWriteFile"
        );
        assert_eq!(
            RpcMethod::UpgradeBootc.as_str(),
            "org.aios.Engine.UpgradeBootc"
        );
        assert_eq!(
            RpcMethod::HudState.as_str(),
            "org.aios.Engine.HudState"
        );
    }

    #[test]
    fn formats_request_json_and_parses_response_ok() {
        let req = RpcRequest {
            method: RpcMethod::YieldVramForGame,
            priority: RequestPriority::GameYield,
            payload_json: "{\"pid\":4242}".to_string(),
        };
        assert_eq!(
            format_request_json(&req),
            "{\"method\":\"org.aios.Engine.YieldVramForGame\",\"priority\":3,\"params\":{\"pid\":4242}}"
        );

        let ok_resp = format_response_json(RpcMethod::GetStatus, true, "{\"ready\":true}");
        assert_eq!(parse_response_ok(&ok_resp), Some(true));

        let err_resp = format_response_json(RpcMethod::EvaluateIntent, false, "{\"error\":\"denied\"}");
        assert_eq!(parse_response_ok(&err_resp), Some(false));

        assert_eq!(parse_response_ok("{ \"ok\" : true , \"result\": {} }"), Some(true));
        assert_eq!(parse_response_ok("{ \"ok\" : false }"), Some(false));
        assert_eq!(parse_response_ok("{\"ok\":trueish}"), None);
        assert_eq!(parse_response_ok("{\"method\":\"org.aios.Engine.GetStatus\"}"), None);
    }

    #[test]
    fn hud_state_response_serializes_extended_schema() {
        let resp = HudStateResponse {
            schema_version: HudStateResponse::SCHEMA_VERSION,
            seq: 42,
            timestamp_ms: 1_700_000_000_000,
            gaming_yield_active: true,
            taint_mask: 3,
            active_profile: "deep-architect".to_string(),
            ac_online: true,
            a2ui_scene: A2UiScene {
                scene_type: "ferrofluid".to_string(),
                transition_ms: 500,
                scene_data: "{\"cardX\":120}".to_string(),
            },
            taint_details: vec![
                TaintDetail {
                    bit: 0x1,
                    source: "ocr_stream".to_string(),
                    reason: "untrusted external text".to_string(),
                },
                TaintDetail {
                    bit: 0x2,
                    source: "secret_read".to_string(),
                    reason: "ssh key material accessed".to_string(),
                },
            ],
            qubo_metrics: QuboMetrics {
                energy: -4.5,
                iterations: 87,
                solve_time_us: 1250,
                converged: true,
            },
        };
        let json = resp.to_json();
        // Backward-compatible camelCase keys
        assert!(json.contains("\"schemaVersion\":1"));
        assert!(json.contains("\"seq\":42"));
        assert!(json.contains("\"timestampMs\":1700000000000"));
        assert!(json.contains("\"gamingYieldActive\":true"));
        assert!(json.contains("\"taintMask\":3"));
        assert!(json.contains("\"activeProfile\":\"deep-architect\""));
        assert!(json.contains("\"acOnline\":true"));
        // New nested fields
        assert!(json.contains("\"sceneType\":\"ferrofluid\""));
        assert!(json.contains("\"transitionMs\":500"));
        assert!(json.contains("\"sceneData\":\"{\\\"cardX\\\":120}\""));
        // Taint details
        assert!(json.contains("\"bit\":1"));
        assert!(json.contains("\"source\":\"ocr_stream\""));
        assert!(json.contains("\"reason\":\"untrusted external text\""));
        assert!(json.contains("\"bit\":2"));
        assert!(json.contains("\"source\":\"secret_read\""));
        // Qubo metrics
        assert!(json.contains("\"energy\":-4.5"));
        assert!(json.contains("\"iterations\":87"));
        assert!(json.contains("\"solveTimeUs\":1250"));
        assert!(json.contains("\"converged\":true"));
    }

    #[test]
    fn hud_state_response_empty_taint_details_serializes_as_empty_array() {
        let resp = HudStateResponse {
            schema_version: HudStateResponse::SCHEMA_VERSION,
            seq: 0,
            timestamp_ms: 0,
            gaming_yield_active: false,
            taint_mask: 0,
            active_profile: "unknown".to_string(),
            ac_online: true,
            a2ui_scene: A2UiScene {
                scene_type: "idle".to_string(),
                transition_ms: 0,
                scene_data: "{}".to_string(),
            },
            taint_details: vec![],
            qubo_metrics: QuboMetrics {
                energy: 0.0,
                iterations: 0,
                solve_time_us: 0,
                converged: false,
            },
        };
        let json = resp.to_json();
        assert!(json.contains("\"taintDetails\":[]"));
        assert!(json.contains("\"schemaVersion\":1"));
    }

    #[test]
    fn declares_hud_watch_rpc_method_name() {
        assert_eq!(
            RpcMethod::HudWatch.as_str(),
            "org.aios.Engine.HudWatch"
        );
    }
}
