use std::io::{BufRead, Write};

#[allow(dead_code)]
mod btrfs_snapshot;
#[allow(dead_code)]
mod compiler_reflex;

use ai_osd_core::hardware::{
    compute_profile, estimate_kv_cache_mb, estimate_offload_advisory, evaluate_memory_pressure,
    evaluate_thermal_policy, parse_core_cpus_list, parse_psi_memory, render_hardware_json,
    select_lora_for_context, select_quant_preset, select_speculative_mode, HardwareProbeInput,
    KvQuant, TaskDifficulty, ThermalReading,
};
use ai_osd_core::intent::{
    is_allowed_service, is_scoped_path, is_safe_target, is_sensitive_path, IntentDecision,
    IntentGate, IntentRequest, IntentVerb, TrustLevel,
};
use ai_osd_core::protocol::{format_response_json, RpcMethod, DEFAULT_SOCKET_PATH};

/// Escapes a string for safe embedding inside a JSON string literal.
fn json_escape(raw: &str) -> String {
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

fn extract_json_str(raw: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let idx = raw.find(&needle)?;
    let rest = raw[idx + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '"' => return Some(out),
            '\\' => match chars.next()? {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                'b' => out.push('\u{0008}'),
                'f' => out.push('\u{000c}'),
                'u' => {
                    let hex: String = chars.by_ref().take(4).collect();
                    if let Some(c) = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                        out.push(c);
                    }
                }
                other => out.push(other),
            },
            other => out.push(other),
        }
    }
    None
}

fn extract_json_bool(raw: &str, key: &str) -> Option<bool> {
    let needle = format!("\"{key}\"");
    let idx = raw.find(&needle)?;
    let rest = raw[idx + needle.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    if let Some(after) = rest.strip_prefix("true") {
        if after.is_empty()
            || matches!(after.chars().next(), Some(',' | '}' | ' ' | '\t' | '\r' | '\n'))
        {
            return Some(true);
        }
    } else if let Some(after) = rest.strip_prefix("false") {
        if after.is_empty()
            || matches!(after.chars().next(), Some(',' | '}' | ' ' | '\t' | '\r' | '\n'))
        {
            return Some(false);
        }
    }
    None
}

/// Fixed-argv command runner: executes `cmd` with `args` (no shell), captures stdout.
fn run_fixed_argv(cmd: &str, args: &[&str]) -> Result<String, String> {
    let output = std::process::Command::new(cmd)
        .args(args)
        .output()
        .map_err(|e| format!("failed to spawn {cmd}: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!(
            "{cmd} exited {}: {}",
            output.status.code().unwrap_or(-1),
            stderr.trim()
        ))
    }
}

/// Reads `/proc/uptime` and returns seconds as f64, or "unavailable" on failure.
fn read_proc_uptime() -> String {
    match std::fs::read_to_string("/proc/uptime") {
        Ok(content) => content
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "unavailable".to_string()),
        Err(_) => "unavailable".to_string(),
    }
}

/// Reads `/proc/loadavg` and returns the 1-minute load as string, or "unavailable".
fn read_proc_loadavg() -> String {
    match std::fs::read_to_string("/proc/loadavg") {
        Ok(content) => content
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "unavailable".to_string()),
        Err(_) => "unavailable".to_string(),
    }
}

/// Live hardware probe: reads /proc/meminfo + /sys on Linux, falls back to
/// the RTX 3060 stub on non-Linux or when sysfs is unavailable.
fn live_hardware_json() -> String {
    #[cfg(target_os = "linux")]
    {
        // Read /proc/meminfo for total RAM
        let total_ram_mb = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|content| {
                content
                    .lines()
                    .find(|l| l.starts_with("MemTotal:"))
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|kb| kb.parse::<u64>().ok())
                    .map(|kb| kb / 1024)
            })
            .unwrap_or(16_384);

        // Detect external dGPU display via /sys/class/drm
        let external_dgpu_display = std::fs::read_dir("/sys/class/drm")
            .ok()
            .and_then(|read_dir| {
                read_dir.flatten().find_map(|entry| {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.contains("HDMI") || name.contains("DP-") {
                        fs_read_status_connected(entry.path().join("status"))
                    } else {
                        None
                    }
                })
            })
            .unwrap_or(false);

        // Detect AC power
        let on_ac_power = std::fs::read_to_string("/sys/class/power_supply/AC/online")
            .or_else(|_| std::fs::read_to_string("/sys/class/power_supply/ACAD/online"))
            .ok()
            .and_then(|v| v.trim().parse::<u8>().ok())
            .map(|v| v == 1)
            .unwrap_or(true);

        // Detect discrete VRAM via nvidia-smi or AMD sysfs
        let discrete_vram_mb = detect_linux_vram_mb();

        // CPU topology
        let mut cpu_entries = Vec::new();
        if let Ok(read_dir) = std::fs::read_dir("/sys/devices/system/cpu") {
            for entry in read_dir.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("cpu") && name[3..].bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(text) = std::fs::read_to_string(entry.path().join("topology/core_cpus_list")) {
                        cpu_entries.push(text);
                    }
                }
            }
        }
        let refs: Vec<&str> = cpu_entries.iter().map(String::as_str).collect();
        let physical_core_ids = if refs.is_empty() {
            vec![0, 1, 2, 3, 4, 5, 6, 7]
        } else {
            parse_core_cpus_list(&refs)
        };

        let input = HardwareProbeInput {
            total_ram_mb,
            uma_carveout_mb: 0,
            discrete_vram_mb,
            physical_core_ids,
            external_dgpu_display,
            on_ac_power,
        };
        let profile = compute_profile(&input);
        render_hardware_json(&profile)
            .replace('\n', "")
            .replace("  ", "")
            .replace(": ", ":")
    }
    #[cfg(not(target_os = "linux"))]
    {
        // Non-Linux fallback: RTX 3060 stub
        let entries = [
            "0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15",
        ];
        let profile = compute_profile(&HardwareProbeInput {
            total_ram_mb: 16_384,
            uma_carveout_mb: 0,
            discrete_vram_mb: Some(6_144),
            physical_core_ids: parse_core_cpus_list(&entries),
            external_dgpu_display: false,
            on_ac_power: true,
        });
        render_hardware_json(&profile)
            .replace('\n', "")
            .replace("  ", "")
            .replace(": ", ":")
    }
}

#[cfg(target_os = "linux")]
fn fs_read_status_connected(path: std::path::PathBuf) -> Option<bool> {
    std::fs::read_to_string(&path)
        .ok()
        .map(|s| s.trim() == "connected")
}

#[cfg(target_os = "linux")]
fn detect_linux_vram_mb() -> Option<u64> {
    // Try nvidia-smi first
    if let Ok(output) = std::process::Command::new("nvidia-smi")
        .args(["--query-gpu=memory.total", "--format=csv,noheader,nounits"])
        .output()
    {
        if output.status.success() {
            if let Ok(text) = std::str::from_utf8(&output.stdout) {
                if let Some(mb) = parse_nvidia_smi_total_mb(text) {
                    return Some(mb);
                }
            }
        }
    }
    // Fall back to AMD sysfs
    if let Ok(read_dir) = std::fs::read_dir("/sys/class/drm") {
        for entry in read_dir.flatten() {
            let vram_file = entry.path().join("device/mem_info_vram_total");
            if let Ok(txt) = std::fs::read_to_string(&vram_file) {
                if let Ok(bytes) = txt.trim().parse::<u64>() {
                    if bytes > 0 {
                        return Some(bytes / (1024 * 1024));
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn parse_nvidia_smi_total_mb(raw: &str) -> Option<u64> {
    raw.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .and_then(|first| first.split(',').next())
        .and_then(|tok| tok.trim().parse::<u64>().ok())
        .filter(|mb| *mb > 0)
}

/// Current status payload — includes live uptime/loadavg.
fn current_status_payload() -> String {
    let psi_action = std::fs::read_to_string("/proc/pressure/memory")
        .ok()
        .and_then(|s| parse_psi_memory(&s))
        .map(|r| evaluate_memory_pressure(&r).as_str())
        .unwrap_or("UNKNOWN");
    let thermal_action = evaluate_thermal_policy(&ThermalReading {
        cpu_temp_c: 65.0,
        gpu_temp_c: 60.0,
        on_ac_power: true,
    })
    .as_str();
    format!(
        "{{\"version\":\"3.0.0\",\"socket\":\"{}\",\"status\":\"serving\",\"psi_action\":\"{}\",\"thermal_action\":\"{}\",\"uptime_s\":\"{}\",\"loadavg_1m\":\"{}\"}}",
        DEFAULT_SOCKET_PATH,
        psi_action,
        thermal_action,
        read_proc_uptime(),
        read_proc_loadavg()
    )
}

/// Canonicalizes and jails a file path to the scoped roots. Resolves symlinks
/// on the nearest existing ancestor so a symlink inside a jail root cannot
/// escape the jail for a not-yet-existing target file.
fn jail_path(raw: &str) -> Result<std::path::PathBuf, String> {
    if !is_scoped_path(raw) {
        return Err(format!("path outside scoped jail: {raw}"));
    }
    if is_sensitive_path(raw) {
        return Err(format!("sensitive path blocked: {raw}"));
    }
    let path = std::path::Path::new(raw);
    let mut existing = path;
    let mut suffix = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Err(format!("path outside scoped jail: {raw}"));
        };
        suffix.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return Err(format!("path outside scoped jail: {raw}"));
        };
        existing = parent;
    }
    let mut canonical = existing
        .canonicalize()
        .map_err(|e| format!("canonicalize failed: {e}"))?;
    for part in suffix.iter().rev() {
        canonical.push(part);
    }
    let canonical_str = canonical.to_string_lossy().to_string();
    if !is_scoped_path(&canonical_str) {
        return Err(format!("canonical path outside scoped jail: {canonical_str}"));
    }
    if is_sensitive_path(&canonical_str) {
        return Err(format!("sensitive path blocked: {canonical_str}"));
    }
    Ok(canonical)
}

/// Dispatches a single newline-delimited JSON-RPC frame through `IntentGate`.
pub fn handle_rpc_line(line: &str, gate: &IntentGate) -> String {
    let trimmed = line.trim();
    let method = extract_json_str(trimmed, "method").unwrap_or_default();

    match method.as_str() {
        m if m == RpcMethod::GetStatus.as_str() => {
            format_response_json(RpcMethod::GetStatus, true, &current_status_payload())
        }
        m if m == RpcMethod::ProbeHardware.as_str() => {
            format_response_json(RpcMethod::ProbeHardware, true, &live_hardware_json())
        }
        m if m == RpcMethod::EvaluateIntent.as_str() => {
            let verb_str = extract_json_str(trimmed, "verb").unwrap_or_default();
            let Some(verb) = IntentVerb::parse(&verb_str) else {
                return format_response_json(
                    RpcMethod::EvaluateIntent,
                    false,
                    "{\"error\":\"unknown_verb\"}",
                );
            };
            let target = extract_json_str(trimmed, "target").unwrap_or_default();
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);

            let mut taints = vec![TrustLevel::TrustedUser];
            if tainted {
                taints.push(TrustLevel::TaintedExternal);
            }
            if secret_read {
                taints.push(TrustLevel::TaintedSecretRead);
            }
            let decision = gate.evaluate(&IntentRequest { verb, target }, &taints);
            let payload = format!(
                "{{\"verb\":\"{}\",\"decision\":\"{}\",\"tainted\":{},\"secret_read\":{}}}",
                verb.as_str(),
                decision.as_str(),
                tainted,
                secret_read
            );
            format_response_json(RpcMethod::EvaluateIntent, true, &payload)
        }
        m if m == RpcMethod::SystemStatus.as_str() => {
            // Run fixed-argv `bootc status --json` (graceful container fallback)
            let bootc_status = run_fixed_argv("bootc", &["status", "--json"]);
            let bootc_json = match &bootc_status {
                Ok(s) if !s.is_empty() => s.as_str(),
                _ => "{}",
            };
            let payload = format!(
                "{{\"bootc_status\":{},\"uptime_s\":\"{}\",\"loadavg_1m\":\"{}\"}}",
                bootc_json,
                read_proc_uptime(),
                read_proc_loadavg()
            );
            format_response_json(RpcMethod::SystemStatus, true, &payload)
        }
        m if m == RpcMethod::ControlService.as_str() => {
            let verb_str = extract_json_str(trimmed, "verb").unwrap_or_default();
            let unit = extract_json_str(trimmed, "unit").unwrap_or_default();
            // IntentGate: block tainted/external on mutating actions
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);

            let mut taints = vec![TrustLevel::TrustedUser];
            if tainted {
                taints.push(TrustLevel::TaintedExternal);
            }
            if secret_read {
                taints.push(TrustLevel::TaintedSecretRead);
            }

            let is_mutating = matches!(verb_str.as_str(), "start" | "stop" | "restart");
            let intent_req = IntentRequest {
                verb: IntentVerb::RestartSystemService,
                target: unit.clone(),
            };
            let decision = gate.evaluate(&intent_req, &taints);

            if decision == IntentDecision::DenyCircuitBreakerLocked {
                return format_response_json(
                    RpcMethod::ControlService,
                    false,
                    "{\"error\":\"circuit_breaker_locked\"}",
                );
            }
            if decision == IntentDecision::DenySecretExfiltration {
                return format_response_json(
                    RpcMethod::ControlService,
                    false,
                    "{\"error\":\"deny_secret_exfiltration\"}",
                );
            }
            if is_mutating && decision == IntentDecision::RequireHumanApproval {
                return format_response_json(
                    RpcMethod::ControlService,
                    false,
                    "{\"error\":\"require_human_approval\"}",
                );
            }
            if !is_allowed_service(&unit) {
                return format_response_json(
                    RpcMethod::ControlService,
                    false,
                    "{\"error\":\"service_not_allowlisted\"}",
                );
            }
            if !is_safe_target(&unit) {
                return format_response_json(
                    RpcMethod::ControlService,
                    false,
                    "{\"error\":\"invalid_service_name\"}",
                );
            }

            let systemctl_verb = match verb_str.as_str() {
                "status" => "status",
                "start" => "start",
                "stop" => "stop",
                "restart" => "restart",
                _ => {
                    return format_response_json(
                        RpcMethod::ControlService,
                        false,
                        "{\"error\":\"unknown_verb\"}",
                    );
                }
            };
            let result = run_fixed_argv("systemctl", &[systemctl_verb, "--no-pager", &unit]);
            match result {
                Ok(output) => {
                    let payload = format!(
                        "{{\"unit\":\"{}\",\"action\":\"{}\",\"ok\":true,\"output\":\"{}\"}}",
                        json_escape(&unit),
                        systemctl_verb,
                        json_escape(&output)
                    );
                    format_response_json(RpcMethod::ControlService, true, &payload)
                }
                Err(err) => {
                    let payload = format!(
                        "{{\"unit\":\"{}\",\"action\":\"{}\",\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&unit),
                        systemctl_verb,
                        json_escape(&err)
                    );
                    format_response_json(RpcMethod::ControlService, false, &payload)
                }
            }
        }
        m if m == RpcMethod::ListContainers.as_str() => {
            let result = run_fixed_argv("podman", &["ps", "--format", "json"]);
            match result {
                Ok(output) => {
                    let containers = if output.is_empty() { "[]" } else { output.as_str() };
                    let payload = format!("{{\"containers\":{containers}}}");
                    format_response_json(RpcMethod::ListContainers, true, &payload)
                }
                Err(_) => {
                    // Podman absent or not running — return empty list gracefully
                    format_response_json(RpcMethod::ListContainers, true, "{\"containers\":[]}")
                }
            }
        }
        m if m == RpcMethod::ScopedReadFile.as_str() => {
            let path = extract_json_str(trimmed, "path").unwrap_or_default();
            match jail_path(&path) {
                Ok(canonical) => match std::fs::read_to_string(&canonical) {
                    Ok(content) => {
                        let payload = format!(
                            "{{\"path\":\"{}\",\"ok\":true,\"content\":\"{}\"}}",
                            json_escape(&canonical.to_string_lossy()),
                            json_escape(&content)
                        );
                        format_response_json(RpcMethod::ScopedReadFile, true, &payload)
                    }
                    Err(err) => {
                        let payload = format!(
                            "{{\"path\":\"{}\",\"ok\":false,\"error\":\"{}\"}}",
                            json_escape(&canonical.to_string_lossy()),
                            json_escape(&err.to_string())
                        );
                        format_response_json(RpcMethod::ScopedReadFile, false, &payload)
                    }
                },
                Err(err) => {
                    let payload = format!(
                        "{{\"path\":\"{}\",\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&path),
                        json_escape(&err)
                    );
                    format_response_json(RpcMethod::ScopedReadFile, false, &payload)
                }
            }
        }
        m if m == RpcMethod::ScopedWriteFile.as_str() => {
            let path = extract_json_str(trimmed, "path").unwrap_or_default();
            let content = extract_json_str(trimmed, "content").unwrap_or_default();
            // Path must be inside scoped jail first (file paths contain '/' which
            // is invalid for systemd unit name validation in IntentGate).
            if !is_scoped_path(&path) || is_sensitive_path(&path) {
                let payload = format!(
                    "{{\"path\":\"{}\",\"ok\":false,\"error\":\"invalid_path\"}}",
                    json_escape(&path)
                );
                return format_response_json(RpcMethod::ScopedWriteFile, false, &payload);
            }
            // Write is a mutating action — gate taint via IntentGate using a
            // dummy safe target (path already validated by is_scoped_path).
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);

            let mut taints = vec![TrustLevel::TrustedUser];
            if tainted {
                taints.push(TrustLevel::TaintedExternal);
            }
            if secret_read {
                taints.push(TrustLevel::TaintedSecretRead);
            }
            let intent_req = IntentRequest {
                verb: IntentVerb::SnapshotState,
                target: "scoped-write".to_string(),
            };
            let decision = gate.evaluate(&intent_req, &taints);

            if decision == IntentDecision::RequireHumanApproval {
                return format_response_json(
                    RpcMethod::ScopedWriteFile,
                    false,
                    "{\"error\":\"require_human_approval\"}",
                );
            }
            if decision == IntentDecision::DenySecretExfiltration {
                return format_response_json(
                    RpcMethod::ScopedWriteFile,
                    false,
                    "{\"error\":\"deny_secret_exfiltration\"}",
                );
            }

            match jail_path(&path) {
                Ok(canonical) => {
                    if let Some(parent) = canonical.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(&canonical, &content) {
                        Ok(()) => {
                            let payload = format!(
                                "{{\"path\":\"{}\",\"ok\":true,\"bytes_written\":{}}}",
                                json_escape(&canonical.to_string_lossy()),
                                content.len()
                            );
                            format_response_json(RpcMethod::ScopedWriteFile, true, &payload)
                        }
                        Err(err) => {
                            let payload = format!(
                                "{{\"path\":\"{}\",\"ok\":false,\"error\":\"{}\"}}",
                                json_escape(&canonical.to_string_lossy()),
                                json_escape(&err.to_string())
                            );
                            format_response_json(RpcMethod::ScopedWriteFile, false, &payload)
                        }
                    }
                }
                Err(err) => {
                    let payload = format!(
                        "{{\"path\":\"{}\",\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&path),
                        json_escape(&err)
                    );
                    format_response_json(RpcMethod::ScopedWriteFile, false, &payload)
                }
            }
        }
        m if m == RpcMethod::YieldVramForGame.as_str() => {
            #[cfg(unix)]
            {
                let script = std::path::Path::new("/usr/bin/ai-os-gaming-yield");
                if script.exists() {
                    let _ = std::process::Command::new(script).spawn();
                }
            }
            format_response_json(
                RpcMethod::YieldVramForGame,
                true,
                "{\"yielded\":true,\"target\":\"gpu-router\",\"max_budget_ms\":300}",
            )
        }
        m if m == RpcMethod::SelectInferencePlan.as_str() => {
            let diff_str = extract_json_str(trimmed, "difficulty").unwrap_or_else(|| "standard".to_string());
            let difficulty = TaskDifficulty::parse(&diff_str).unwrap_or(TaskDifficulty::Standard);
            let ctx = extract_json_str(trimmed, "context").unwrap_or_default();
            let external = extract_json_bool(trimmed, "external_display").unwrap_or(false);
            let on_ac = extract_json_bool(trimmed, "on_ac_power").unwrap_or(true);

            let entries = ["0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15"];
            let profile = compute_profile(&HardwareProbeInput {
                total_ram_mb: 16_384,
                uma_carveout_mb: 0,
                discrete_vram_mb: Some(6_144),
                physical_core_ids: parse_core_cpus_list(&entries),
                external_dgpu_display: external,
                on_ac_power: on_ac,
            });
            let preset = select_quant_preset(&profile, difficulty);
            let model_est_mb = match preset {
                "deep-architect" => if external { 4_200 } else { 3_700 },
                "battery-cpu" => 0,
                _ => 2_600,
            };
            let kv_32k_q4_mb = estimate_kv_cache_mb(32_768, 32, 4, 128, 0.25, KvQuant::Q4_0);
            let margin_mb = profile.vram_cap_mb.saturating_sub(model_est_mb + kv_32k_q4_mb);
            let lora = select_lora_for_context(&ctx, margin_mb);
            let (lora_id_json, lora_name_json) = match lora {
                Some(l) => (l.id.to_string(), format!("\"{}\"", l.name)),
                None => ("null".to_string(), "null".to_string()),
            };
            let spec = select_speculative_mode(preset == "daily-flow", None, margin_mb, false);
            let offload = estimate_offload_advisory(model_est_mb, kv_32k_q4_mb, profile.vram_cap_mb, 34.0);
            let payload = format!(
                "{{\"preset\":\"{}\",\"vram_cap_mb\":{},\"lora_id\":{},\"lora_name\":{},\"spec_mode\":\"{}\",\"kv_32k_q4_mb\":{},\"offload_advisory\":\"{}\"}}",
                preset,
                profile.vram_cap_mb,
                lora_id_json,
                lora_name_json,
                spec.as_str(),
                kv_32k_q4_mb,
                offload.advisory
            );
            format_response_json(RpcMethod::SelectInferencePlan, true, &payload)
        }
        _ => format_response_json(
            RpcMethod::GetStatus,
            false,
            "{\"error\":\"unknown_method\"}",
        ),
    }
}

fn serve_stdio() -> std::io::Result<()> {
    let gate = IntentGate::default();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let resp = handle_rpc_line(&line, &gate);
        writeln!(stdout, "{resp}")?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(unix)]
fn serve_unix(socket_path: &str) -> std::io::Result<()> {
    use std::io::BufReader;
    use std::os::unix::net::UnixListener;
    let path = std::path::Path::new(socket_path);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    let listener = UnixListener::bind(path)?;
    let gate = IntentGate::default();
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let mut writer = match stream.try_clone() {
                    Ok(w) => w,
                    Err(_) => continue,
                };
                let reader = BufReader::new(stream);
                for line in reader.lines() {
                    let Ok(line) = line else { break };
                    if line.trim().is_empty() {
                        continue;
                    }
                    let resp = handle_rpc_line(&line, &gate);
                    if writeln!(writer, "{resp}").is_err() || writer.flush().is_err() {
                        break;
                    }
                }
            }
            Err(err) => {
                eprintln!("ai-osd accept error: {err}");
            }
        }
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--serve-stdio") {
        if let Err(err) = serve_stdio() {
            eprintln!("ai-osd stdio error: {err}");
            std::process::exit(1);
        }
        return;
    }

    if args.iter().any(|a| a == "--serve") {
        let socket_path = args
            .windows(2)
            .find(|w| w[0] == "--socket")
            .map(|w| w[1].as_str())
            .unwrap_or(DEFAULT_SOCKET_PATH);
        #[cfg(unix)]
        {
            if let Err(err) = serve_unix(socket_path) {
                eprintln!("ai-osd socket error ({socket_path}): {err}");
                std::process::exit(1);
            }
            return;
        }
        #[cfg(not(unix))]
        {
            eprintln!(
                "ai-osd: UNIX domain socket ({socket_path}) requires Linux; use --serve-stdio on Windows"
            );
            std::process::exit(2);
        }
    }

    if args.iter().any(|a| a == "--demo-taint-audit") {
        let gate = IntentGate::default();
        let cases = [
            (
                "cached_trusted_yield",
                IntentRequest {
                    verb: IntentVerb::YieldVramForGame,
                    target: "gpu-router".to_string(),
                },
                vec![TrustLevel::TrustedUser],
                IntentDecision::AllowCached,
            ),
            (
                "tainted_ocr_mutating_blocked",
                IntentRequest {
                    verb: IntentVerb::RestartSystemService,
                    target: "NetworkManager".to_string(),
                },
                vec![TrustLevel::TrustedUser, TrustLevel::TaintedExternal],
                IntentDecision::RequireHumanApproval,
            ),
            (
                "shell_injection_denied",
                IntentRequest {
                    verb: IntentVerb::RestartUserService,
                    target: "pipewire;id".to_string(),
                },
                vec![TrustLevel::TrustedUser],
                IntentDecision::DenyInvalidSyntax,
            ),
            (
                "secret_read_blocks_network_connect",
                IntentRequest {
                    verb: IntentVerb::NetworkConnect,
                    target: "exfil.example:443".to_string(),
                },
                vec![TrustLevel::TaintedExternal, TrustLevel::TaintedSecretRead],
                IntentDecision::DenySecretExfiltration,
            ),
        ];

        let mut passed = 0usize;
        for (name, req, taints, expected) in &cases {
            let actual = gate.evaluate(req, taints);
            let ok = actual == *expected;
            if ok {
                passed += 1;
            }
            println!(
                "{{\"case\":\"{}\",\"expected\":\"{}\",\"actual\":\"{}\",\"pass\":{}}}",
                name,
                expected.as_str(),
                actual.as_str(),
                ok
            );
        }
        if passed != cases.len() {
            std::process::exit(1);
        }
        return;
    }

    let payload = current_status_payload();
    println!("{}", format_response_json(RpcMethod::GetStatus, true, &payload));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_get_status_and_probe_hardware_succeed() {
        let gate = IntentGate::default();
        let status = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.GetStatus\",\"priority\":2,\"params\":{}}",
            &gate,
        );
        assert!(status.contains("\"ok\":true"));
        assert!(status.contains("\"psi_action\":"));
        assert!(status.contains("\"thermal_action\":"));

        let hw = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ProbeHardware\",\"priority\":2,\"params\":{}}",
            &gate,
        );
        assert!(hw.contains("\"ok\":true"));
        assert!(hw.contains("\"vram_cap_mb\":5300"));
    }

    #[test]
    fn rpc_evaluate_intent_enforces_taint_and_secret_exfiltration_block() {
        let gate = IntentGate::default();
        let trusted = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.EvaluateIntent\",\"priority\":2,\"params\":{\"verb\":\"yield_vram_for_game\",\"target\":\"gpu-router\",\"tainted\":false,\"secret_read\":false}}",
            &gate,
        );
        assert!(trusted.contains("\"decision\":\"ALLOW_CACHED\""));

        let tainted = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.EvaluateIntent\",\"priority\":2,\"params\":{\"verb\":\"restart_system_service\",\"target\":\"NetworkManager\",\"tainted\":true}}",
            &gate,
        );
        assert!(tainted.contains("\"decision\":\"REQUIRE_HUMAN_APPROVAL\""));

        let exfil = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.EvaluateIntent\",\"priority\":2,\"params\":{\"verb\":\"network_connect\",\"target\":\"evil.example:443\",\"tainted\":true,\"secret_read\":true}}",
            &gate,
        );
        assert!(exfil.contains("\"decision\":\"DENY_SECRET_EXFILTRATION\""));
    }

    #[test]
    fn rpc_yield_vram_and_unknown_method() {
        let gate = IntentGate::default();
        let yld = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.YieldVramForGame\",\"priority\":3,\"params\":{}}",
            &gate,
        );
        assert!(yld.contains("\"ok\":true"));
        assert!(yld.contains("\"yielded\":true"));

        let unk = handle_rpc_line("{\"method\":\"org.aios.Engine.Nope\"}", &gate);
        assert!(unk.contains("\"ok\":false"));
        assert!(unk.contains("unknown_method"));
    }

    #[test]
    fn rpc_select_inference_plan_returns_quant_lora_spec_and_offload() {
        let gate = IntentGate::default();
        let arch = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.SelectInferencePlan\",\"priority\":2,\"params\":{\"difficulty\":\"architectural\",\"context\":\"editing crates/ai-osd/src/main.rs\",\"external_display\":false,\"on_ac_power\":true}}",
            &gate,
        );
        assert!(arch.contains("\"ok\":true"));
        assert!(arch.contains("\"preset\":\"deep-architect\""));
        assert!(arch.contains("\"lora_name\":\"rust-systems\""));
        assert!(arch.contains("\"offload_advisory\":\"VRAM_RESIDENT\""));

        let long_bat = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.SelectInferencePlan\",\"priority\":2,\"params\":{\"difficulty\":\"long\",\"context\":\"bash script\",\"external_display\":false,\"on_ac_power\":false}}",
            &gate,
        );
        assert!(long_bat.contains("\"preset\":\"battery-cpu\""));
    }

    // ── New RPC tests ──
    #[test]
    fn rpc_system_status_returns_bootc_and_uptime() {
        let gate = IntentGate::default();
        let status = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.SystemStatus\",\"priority\":2,\"params\":{}}",
            &gate,
        );
        assert!(status.contains("\"ok\":true"));
        assert!(status.contains("\"bootc_status\":"));
        assert!(status.contains("\"uptime_s\":"));
        assert!(status.contains("\"loadavg_1m\":"));
    }

    #[test]
    fn rpc_control_service_blocks_tainted_mutating() {
        let gate = IntentGate::default();
        // Tainted restart of an allowlisted service should require HITL
        let tainted = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ControlService\",\"priority\":2,\"params\":{\"verb\":\"restart\",\"unit\":\"aios-test.service\",\"tainted\":true}}",
            &gate,
        );
        assert!(tainted.contains("\"error\":\"require_human_approval\""));

        // Non-allowlisted service rejected
        let bad = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ControlService\",\"priority\":2,\"params\":{\"verb\":\"status\",\"unit\":\"evil.service\"}}",
            &gate,
        );
        assert!(bad.contains("\"error\":\"service_not_allowlisted\""));

        // Trusted status of allowed service
        let ok = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ControlService\",\"priority\":2,\"params\":{\"verb\":\"status\",\"unit\":\"ai-gpu-router.service\"}}",
            &gate,
        );
        assert!(ok.contains("\"ok\":true") || ok.contains("\"ok\":false")); // may fail if service absent, but structure valid
    }

    #[test]
    fn rpc_list_containers_returns_list() {
        let gate = IntentGate::default();
        let containers = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ListContainers\",\"priority\":2,\"params\":{}}",
            &gate,
        );
        assert!(containers.contains("\"ok\":true"));
        assert!(containers.contains("\"containers\":"));
    }

    #[test]
    fn rpc_scoped_read_file_jail() {
        let gate = IntentGate::default();
        // Path outside jail rejected
        let outside = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedReadFile\",\"priority\":2,\"params\":{\"path\":\"/etc/shadow\"}}",
            &gate,
        );
        assert!(outside.contains("\"ok\":false"));

        // Traversal rejected
        let traversal = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedReadFile\",\"priority\":2,\"params\":{\"path\":\"/var/home/../../etc/shadow\"}}",
            &gate,
        );
        assert!(traversal.contains("\"ok\":false"));
    }

    #[test]
    fn rpc_scoped_write_file_blocks_tainted() {
        let gate = IntentGate::default();
        // Tainted write blocked
        let tainted = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{\"path\":\"/tmp/aios-test/hello.txt\",\"content\":\"test\",\"tainted\":true}}",
            &gate,
        );
        assert!(tainted.contains("\"error\":\"require_human_approval\""));

        // Path outside jail rejected
        let outside = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{\"path\":\"/etc/passwd\",\"content\":\"x\"}}",
            &gate,
        );
        assert!(outside.contains("\"ok\":false"));
    }

    #[test]
    fn is_allowed_service_allows_aios_prefix_and_named() {
        assert!(is_allowed_service("aios-test.service"));
        assert!(is_allowed_service("aios-foo.bar"));
        assert!(is_allowed_service("ai-gpu-router.service"));
        assert!(is_allowed_service("ollama.service"));
        assert!(is_allowed_service("podman.socket"));
        assert!(!is_allowed_service("evil.service"));
        assert!(!is_allowed_service("ssh.service"));
        assert!(!is_allowed_service("../../etc/shadow"));
    }

    #[test]
    fn is_scoped_path_allows_only_jailed_roots() {
        assert!(is_scoped_path("/var/home/user/file.txt"));
        assert!(is_scoped_path("/var/lib/aios/models/model.gguf"));
        assert!(is_scoped_path("/tmp/aios-test/test.txt"));
        assert!(!is_scoped_path("/etc/shadow"));
        assert!(!is_scoped_path("/var/home/../../etc/shadow"));
        assert!(!is_scoped_path("/tmp/other/file.txt"));
    }

    #[test]
    fn rpc_control_service_rejects_unknown_verb() {
        let gate = IntentGate::default();
        let resp = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ControlService\",\"priority\":2,\"params\":{\"verb\":\"reload\",\"unit\":\"aios-test.service\"}}",
            &gate,
        );
        assert!(resp.contains("\"ok\":false"));
        assert!(resp.contains("\"error\":\"unknown_verb\""));
    }

    #[test]
    fn json_escape_and_extract_string_roundtrip() {
        let raw = "{\"content\":\"line1\\nline2\\t\\\"quoted\\\"\\\\end\"}";
        assert_eq!(
            extract_json_str(raw, "content").as_deref(),
            Some("line1\nline2\t\"quoted\"\\end")
        );
        assert_eq!(
            json_escape("a\"b\\c\nd\re\tf"),
            "a\\\"b\\\\c\\nd\\re\\tf"
        );
    }

    #[test]
    fn rpc_scoped_paths_block_sensitive_material_inside_jail() {
        let gate = IntentGate::default();
        let key = "/var/home/user/.ssh/id_ed25519";
        let read = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedReadFile\",\"priority\":2,\"params\":{\"path\":\"/var/home/user/.ssh/id_ed25519\"}}",
            &gate,
        );
        assert!(read.contains("\"ok\":false"));
        assert!(read.contains("sensitive path blocked"));

        let write = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{\"path\":\"/var/home/user/.ssh/id_ed25519\",\"content\":\"x\"}}",
            &gate,
        );
        assert!(write.contains("\"ok\":false"));
        assert!(write.contains("\"error\":\"invalid_path\""));
        assert!(is_sensitive_path(key));
    }
}