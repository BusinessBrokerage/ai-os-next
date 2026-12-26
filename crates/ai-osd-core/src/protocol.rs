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
}
