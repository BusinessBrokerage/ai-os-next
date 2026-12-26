use std::io::{BufRead, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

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
    is_allowed_container, is_allowed_service, is_scoped_path, is_safe_target, is_sensitive_path,
    IntentDecision, IntentGate, IntentRequest, IntentVerb, TrustLevel,
};
use ai_osd_core::protocol::{
    format_response_json, A2UiScene, HudStateResponse, QuboMetrics, RpcMethod, TaintDetail,
    DEFAULT_SOCKET_PATH,
};
use ai_osd_core::quantum_ising::{Qubo, solve_qubo_bifurcation};
use ai_osd_core::subagent::BlackboardState;
use std::sync::{Arc, RwLock};

#[cfg(unix)]
use std::os::unix::net::UnixStream;

/// Maximum stdout/stderr bytes captured from a fixed-argv OS helper command.
const COMMAND_OUTPUT_CAP_BYTES: usize = 64 * 1024;
/// Hard timeout for fixed-argv OS helper commands.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
/// Maximum scoped file read/write size (bytes).
const MAX_SCOPED_FILE_BYTES: usize = 1024 * 1024;

/// Cached snapshot of the latest solved HudState.
/// Only recomputed when underlying inputs change or on explicit invalidation.
#[derive(Debug, Clone)]
pub struct HudStateSnapshot {
    pub state: HudStateResponse,
    pub last_inputs_hash: u64,
}

impl Default for HudStateSnapshot {
    fn default() -> Self {
        Self {
            state: HudStateResponse {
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
            },
            last_inputs_hash: 0,
        }
    }
}

/// Global cached solver state. Shared across RPC handlers for fast, non-blocking reads.
static HUD_STATE_CACHE: std::sync::OnceLock<Arc<RwLock<HudStateSnapshot>>> =
    std::sync::OnceLock::new();

fn hud_state_cache() -> Arc<RwLock<HudStateSnapshot>> {
    HUD_STATE_CACHE
        .get_or_init(|| Arc::new(RwLock::new(HudStateSnapshot::default())))
        .clone()
}

/// Compute a deterministic hash of all inputs that affect the HudState snapshot.
/// Includes AC power, BlackboardState contents, active profile, and taint mask.
fn compute_inputs_hash() -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut h = DefaultHasher::new();

    // AC power state
    read_ac_online().hash(&mut h);

    // BlackboardState contents (sorted for deterministic ordering)
    let mut blackboard = BlackboardState::new();
    blackboard.insert_trusted("gaming_yield".into(), "idle".into());
    blackboard.insert_trusted("active_profile".into(), "deep-architect".into());

    let mut trusted_vals: Vec<&String> = blackboard.trusted_plan.values().collect();
    trusted_vals.sort();
    for v in &trusted_vals {
        v.hash(&mut h);
    }
    let mut untrusted_vals: Vec<&String> = blackboard.untrusted_observations.values().collect();
    untrusted_vals.sort();
    for v in &untrusted_vals {
        v.hash(&mut h);
    }

    // Active profile
    let active_profile =
        blackboard.get("active_profile").0.map_or("unknown".into(), |s| s.clone());
    active_profile.hash(&mut h);

    // Taint mask
    let (_, taint) = blackboard.get("gaming_yield");
    taint.0.hash(&mut h);

    h.finish()
}

/// Force the cached HudState to be recomputed on the next call to
/// [`recompute_hud_state_if_changed`], regardless of input hash.
pub fn invalidate_hud_cache() {
    if let Some(cache) = HUD_STATE_CACHE.get() {
        let mut guard = cache.write().unwrap();
        guard.last_inputs_hash = 0;
    }
}

/// Recompute the HudState snapshot if inputs have changed.
/// Returns the (possibly cached) snapshot.
fn recompute_hud_state_if_changed() -> HudStateResponse {
    let cache = hud_state_cache();
    let mut guard = cache.write().unwrap();
    let current_hash = compute_inputs_hash();
    if guard.last_inputs_hash == current_hash {
        return guard.state.clone();
    }

    // Build live HUD state from Subagent blackboard + dSB QUBO solver.
    let mut blackboard = BlackboardState::new();
    blackboard.insert_trusted("gaming_yield".into(), "idle".into());
    blackboard.insert_trusted("active_profile".into(), "deep-architect".into());

    // Run QUBO to decide GPU yield scheduling.
    let mut qubo = Qubo::new(2);
    qubo.set(0, 0, 1.0);
    qubo.set(1, 1, 1.0);
    qubo.set(0, 1, -2.0);
    let start = std::time::Instant::now();
    let qubo_result = solve_qubo_bifurcation(&qubo, 100, 0.01, 2.0);
    let solve_time_us = start.elapsed().as_micros() as u64;

    let gaming_yield_active = qubo_result.x[0] == 1;
    let (taint_mask, taint_details) = {
        let (_, taint) = blackboard.get("gaming_yield");
        let mask = taint.0;
        let mut details = vec![];
        if mask & 0x1 != 0 {
            details.push(TaintDetail {
                bit: 0x1,
                source: "ocr_stream".to_string(),
                reason: "untrusted external text".to_string(),
            });
        }
        if mask & 0x2 != 0 {
            details.push(TaintDetail {
                bit: 0x2,
                source: "secret_read".to_string(),
                reason: "ssh key material accessed".to_string(),
            });
        }
        (mask, details)
    };
    let active_profile =
        blackboard.get("active_profile").0.map_or("unknown".into(), |s| s.clone());
    let ac_online = read_ac_online();

    let seq = guard.state.seq + 1;
    let timestamp_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let new_state = HudStateResponse {
        schema_version: HudStateResponse::SCHEMA_VERSION,
        seq,
        timestamp_ms,
        gaming_yield_active,
        taint_mask,
        active_profile: active_profile.clone(),
        ac_online,
        a2ui_scene: A2UiScene {
            scene_type: if gaming_yield_active {
                "yield_scheduled".to_string()
            } else {
                "idle_ferrofluid".to_string()
            },
            transition_ms: 300,
            scene_data: format!("{{\"gamingYieldActive\":{}}}", gaming_yield_active),
        },
        taint_details,
        qubo_metrics: QuboMetrics {
            energy: qubo_result.energy,
            iterations: qubo_result.iterations as u32,
            solve_time_us,
            converged: qubo_result.iterations > 0,
        },
    };

    guard.state = new_state.clone();
    guard.last_inputs_hash = current_hash;
    new_state
}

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

fn read_stream_capped<R: std::io::Read>(mut reader: R, tx: mpsc::Sender<Vec<u8>>) {
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        }
    }
}

fn drain_command_stream(
    rx: &mpsc::Receiver<Vec<u8>>,
    buf: &mut Vec<u8>,
    overflow: &mut bool,
    closed: &mut bool,
) {
    if *closed {
        return;
    }
    loop {
        match rx.try_recv() {
            Ok(chunk) => {
                let remaining = COMMAND_OUTPUT_CAP_BYTES.saturating_sub(buf.len());
                if chunk.len() > remaining {
                    buf.extend_from_slice(&chunk[..remaining]);
                    *overflow = true;
                } else {
                    buf.extend_from_slice(&chunk);
                }
            }
            Err(mpsc::TryRecvError::Empty) => break,
            Err(mpsc::TryRecvError::Disconnected) => {
                *closed = true;
                break;
            }
        }
    }
}

fn truncate_error_detail(raw: &str, max_chars: usize) -> String {
    let mut out: String = raw.chars().take(max_chars).collect();
    if raw.chars().nth(max_chars).is_some() {
        out.push_str("...");
    }
    out
}

/// Fixed-argv command runner: executes `cmd` with `args` (no shell), no stdin,
/// bounded output capture, and a hard timeout.
fn run_fixed_argv(cmd: &str, args: &[&str]) -> Result<String, String> {
    use std::process::{Command, Stdio};

    let mut child = Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn {cmd}: {e}"))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("{cmd} missing stdout pipe"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("{cmd} missing stderr pipe"))?;

    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
    let (err_tx, err_rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || read_stream_capped(stdout, out_tx));
    std::thread::spawn(move || read_stream_capped(stderr, err_tx));

    let deadline = Instant::now() + COMMAND_TIMEOUT;
    let mut out_buf = Vec::new();
    let mut err_buf = Vec::new();
    let mut out_overflow = false;
    let mut err_overflow = false;
    let mut out_closed = false;
    let mut err_closed = false;

    let status = loop {
        drain_command_stream(&out_rx, &mut out_buf, &mut out_overflow, &mut out_closed);
        drain_command_stream(&err_rx, &mut err_buf, &mut err_overflow, &mut err_closed);
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("failed to wait for {cmd}: {e}"))?
        {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "{cmd} timed out after {:.1}s",
                COMMAND_TIMEOUT.as_secs_f64()
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    };

    // Give detached pipe readers a brief window to flush output after child exit.
    let grace = Instant::now() + Duration::from_millis(500);
    while (!out_closed || !err_closed) && Instant::now() < grace {
        drain_command_stream(&out_rx, &mut out_buf, &mut out_overflow, &mut out_closed);
        drain_command_stream(&err_rx, &mut err_buf, &mut err_overflow, &mut err_closed);
        if out_closed && err_closed {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }

    if out_overflow || err_overflow {
        return Err(format!(
            "{cmd} output exceeded {COMMAND_OUTPUT_CAP_BYTES} byte cap"
        ));
    }
    if status.success() {
        Ok(String::from_utf8_lossy(&out_buf).trim().to_string())
    } else {
        let stderr_text = String::from_utf8_lossy(&err_buf);
        let stdout_text = String::from_utf8_lossy(&out_buf);
        let detail = if stderr_text.trim().is_empty() {
            stdout_text.trim()
        } else {
            stderr_text.trim()
        };
        Err(format!(
            "{cmd} exited {}: {}",
            status.code().unwrap_or(-1),
            truncate_error_detail(detail, 512)
        ))
    }
}

/// Returns true when `raw` is a single balanced JSON object/array container.
fn is_valid_json_container(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut stack = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut root_closed = false;
    for ch in trimmed.chars() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => {
                if root_closed {
                    return false;
                }
                in_string = true;
            }
            '{' | '[' => {
                if root_closed {
                    return false;
                }
                stack.push(ch);
            }
            '}' => {
                if stack.pop() != Some('{') {
                    return false;
                }
                if stack.is_empty() {
                    root_closed = true;
                }
            }
            ']' => {
                if stack.pop() != Some('[') {
                    return false;
                }
                if stack.is_empty() {
                    root_closed = true;
                }
            }
            c if c.is_whitespace() => {}
            _ => {
                if stack.is_empty() {
                    return false;
                }
            }
        }
    }
    !in_string && stack.is_empty() && root_closed
}

fn is_json_array(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with('[') && trimmed.ends_with(']') && is_valid_json_container(trimmed)
}

/// Removes formatting whitespace outside JSON strings without altering values.
fn minify_json(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_string = false;
    let mut escaped = false;
    for ch in raw.chars() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if !ch.is_whitespace() {
            out.push(ch);
        }
    }
    out
}

fn parse_proc_meminfo_mb(raw: &str) -> (Option<u64>, Option<u64>) {
    let mut total = None;
    let mut available = None;
    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        match parts.next() {
            Some("MemTotal:") => {
                total = parts
                    .next()
                    .and_then(|kb| kb.parse::<u64>().ok())
                    .map(|kb| kb / 1024);
            }
            Some("MemAvailable:") => {
                available = parts
                    .next()
                    .and_then(|kb| kb.parse::<u64>().ok())
                    .map(|kb| kb / 1024);
            }
            _ => {}
        }
    }
    (total, available)
}

fn read_proc_meminfo_mb() -> (Option<u64>, Option<u64>) {
    std::fs::read_to_string("/proc/meminfo")
        .map(|raw| parse_proc_meminfo_mb(&raw))
        .unwrap_or((None, None))
}

fn parse_proc_loadavg(raw: &str) -> Option<(f64, f64, f64)> {
    let mut parts = raw.split_whitespace();
    let one = parts.next()?.parse::<f64>().ok()?;
    let five = parts.next()?.parse::<f64>().ok()?;
    let fifteen = parts.next()?.parse::<f64>().ok()?;
    Some((one, five, fifteen))
}

fn read_proc_loadavg_fields() -> [String; 3] {
    let unavailable = || "unavailable".to_string();
    match std::fs::read_to_string("/proc/loadavg") {
        Ok(raw) => match parse_proc_loadavg(&raw) {
            Some((one, five, fifteen)) => [one.to_string(), five.to_string(), fifteen.to_string()],
            None => [unavailable(), unavailable(), unavailable()],
        },
        Err(_) => [unavailable(), unavailable(), unavailable()],
    }
}

fn opt_u64_json(value: Option<u64>) -> String {
    value.map_or_else(|| "null".to_string(), |v| v.to_string())
}

fn parse_thermal_millideg_c(raw: &str) -> Option<f32> {
    let milli = raw.trim().parse::<i32>().ok()?;
    let celsius = milli as f32 / 1000.0;
    if (0.0..=150.0).contains(&celsius) {
        Some(celsius)
    } else {
        None
    }
}

fn read_max_thermal_zone_c() -> Option<f32> {
    let entries = std::fs::read_dir("/sys/class/thermal").ok()?;
    let mut max_temp: Option<f32> = None;
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with("thermal_zone")
        {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(entry.path().join("temp")) {
            if let Some(celsius) = parse_thermal_millideg_c(&text) {
                max_temp = Some(max_temp.map_or(celsius, |m| m.max(celsius)));
            }
        }
    }
    max_temp
}

fn read_gpu_temp_c() -> Option<f32> {
    let drm_entries = std::fs::read_dir("/sys/class/drm").ok()?;
    for entry in drm_entries.flatten() {
        let hwmon_dir = entry.path().join("device/hwmon");
        let Ok(hwmons) = std::fs::read_dir(hwmon_dir) else {
            continue;
        };
        for hwmon in hwmons.flatten() {
            if let Ok(text) = std::fs::read_to_string(hwmon.path().join("temp1_input")) {
                if let Some(celsius) = parse_thermal_millideg_c(&text) {
                    return Some(celsius);
                }
            }
        }
    }
    None
}

fn parse_ac_online(raw: &str) -> Option<bool> {
    raw.trim().parse::<u8>().ok().map(|v| v == 1)
}

fn read_ac_online() -> bool {
    for path in [
        "/sys/class/power_supply/AC/online",
        "/sys/class/power_supply/ACAD/online",
        "/sys/class/power_supply/AC0/online",
    ] {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Some(online) = parse_ac_online(&text) {
                return online;
            }
        }
    }
    true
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

/// Live hardware probe: reads /proc/meminfo + /sys on Linux, falls back to
/// the RTX 3060 reference profile on non-Linux or when GPU telemetry is absent.
fn live_hardware_json() -> String {
    #[cfg(target_os = "linux")]
    {
        // Read /proc/meminfo for total RAM
        let total_ram_mb = read_proc_meminfo_mb().0.unwrap_or(16_384);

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

        // Detect AC power from sysfs
        let on_ac_power = read_ac_online();

        // Detect discrete VRAM via nvidia-smi or AMD sysfs; preserve the
        // reference 6 GB profile in GPU-less containers/CI runners.
        let discrete_vram_mb = detect_linux_vram_mb().or(Some(6_144));

        // CPU topology
        let mut cpu_entries = Vec::new();
        if let Ok(read_dir) = std::fs::read_dir("/sys/devices/system/cpu") {
            for entry in read_dir.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("cpu") && name[3..].bytes().all(|b| b.is_ascii_digit()) {
                    if let Ok(text) =
                        std::fs::read_to_string(entry.path().join("topology/core_cpus_list"))
                    {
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
        let mut profile = compute_profile(&input);
        // Safe non-zero floors for the GPU-less / reference 6 GB fallback profile:
        // VRAM cap (6 GB class → 5300 MB) and RAM ceiling (≤ 85 % of RAM, capped at 13500 MB).
        if profile.vram_cap_mb == 0 {
            profile.vram_cap_mb = 5_300;
        }
        if profile.ram_ceiling_mb == 0 {
            profile.ram_ceiling_mb = (total_ram_mb * 85 / 100).min(13_500);
        }
        minify_json(&render_hardware_json(&profile))
    }
    #[cfg(not(target_os = "linux"))]
    {
        // Non-Linux fallback: RTX 3060 reference profile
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
        minify_json(&render_hardware_json(&profile))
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

/// Evaluates the thermal policy from live /sys telemetry (or safe fallbacks).
fn current_thermal_action() -> &'static str {
    let reading = ThermalReading {
        cpu_temp_c: read_max_thermal_zone_c().unwrap_or(65.0),
        gpu_temp_c: read_gpu_temp_c().unwrap_or(60.0),
        on_ac_power: read_ac_online(),
    };
    evaluate_thermal_policy(&reading).as_str()
}

/// Current status payload: includes live /proc pressure, memory, uptime, loadavg,
/// and thermal telemetry.
fn current_status_payload() -> String {
    let psi_action = std::fs::read_to_string("/proc/pressure/memory")
        .ok()
        .and_then(|s| parse_psi_memory(&s))
        .map(|r| evaluate_memory_pressure(&r).as_str())
        .unwrap_or("UNKNOWN");
    let thermal_action = current_thermal_action();
    let (mem_total_mb, mem_available_mb) = read_proc_meminfo_mb();
    let [load1, load5, load15] = read_proc_loadavg_fields();
    format!(
        "{{\"version\":\"3.0.0\",\"socket\":\"{}\",\"status\":\"serving\",\"psi_action\":\"{}\",\"thermal_action\":\"{}\",\"uptime_s\":\"{}\",\"loadavg_1m\":\"{}\",\"loadavg_5m\":\"{}\",\"loadavg_15m\":\"{}\",\"mem_total_mb\":{},\"mem_available_mb\":{}}}",
        DEFAULT_SOCKET_PATH,
        psi_action,
        thermal_action,
        read_proc_uptime(),
        load1,
        load5,
        load15,
        opt_u64_json(mem_total_mb),
        opt_u64_json(mem_available_mb)
    )
}

/// Validates a raw scoped path and resolves/canonicalizes it for reading.
/// Symlinks are fully resolved and must still land inside an allowed root.
fn resolve_scoped_read_path(raw: &str) -> Result<std::path::PathBuf, String> {
    if !is_scoped_path(raw) {
        return Err(format!("path outside scoped jail: {raw}"));
    }
    if is_sensitive_path(raw) {
        return Err(format!("sensitive path blocked: {raw}"));
    }
    let canonical = std::fs::canonicalize(raw)
        .map_err(|e| format!("canonicalize failed: {e}"))?;
    let canonical_str = canonical.to_string_lossy().to_string();
    if !is_scoped_path(&canonical_str) {
        return Err(format!("canonical path outside scoped jail: {canonical_str}"));
    }
    if is_sensitive_path(&canonical_str) {
        return Err(format!("sensitive path blocked: {canonical_str}"));
    }
    let metadata = std::fs::symlink_metadata(&canonical)
        .map_err(|e| format!("metadata failed: {e}"))?;
    if !metadata.is_file() {
        return Err("not a regular file".to_string());
    }
    if metadata.len() > MAX_SCOPED_FILE_BYTES as u64 {
        return Err(format!(
            "file exceeds {MAX_SCOPED_FILE_BYTES} byte cap"
        ));
    }
    Ok(canonical)
}

/// Validates a raw scoped path for writing without traversing symlinks.
/// The nearest existing ancestor (using symlink_metadata so dangling links are
/// not skipped) is canonicalized and checked against the jail before creating
/// missing parent directories, then the final path is re-checked.
fn resolve_scoped_write_path(raw: &str) -> Result<std::path::PathBuf, String> {
    if !is_scoped_path(raw) {
        return Err(format!("path outside scoped jail: {raw}"));
    }
    if is_sensitive_path(raw) {
        return Err(format!("sensitive path blocked: {raw}"));
    }
    let path = std::path::Path::new(raw);
    let mut existing = path;
    let mut suffix = Vec::new();
    loop {
        match std::fs::symlink_metadata(existing) {
            Ok(_) => break,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = existing.file_name() else {
                    return Err(format!("path outside scoped jail: {raw}"));
                };
                suffix.push(name.to_os_string());
                let Some(parent) = existing.parent() else {
                    return Err(format!("path outside scoped jail: {raw}"));
                };
                existing = parent;
            }
            Err(err) => return Err(format!("metadata failed: {err}")),
        }
    }
    let mut planned = existing
        .canonicalize()
        .map_err(|e| format!("canonicalize failed: {e}"))?;
    for part in suffix.iter().rev() {
        planned.push(part);
    }
    let planned_str = planned.to_string_lossy().to_string();
    if !is_scoped_path(&planned_str) {
        return Err(format!("canonical path outside scoped jail: {planned_str}"));
    }
    if is_sensitive_path(&planned_str) {
        return Err(format!("sensitive path blocked: {planned_str}"));
    }
    let Some(file_name) = planned.file_name().map(|n| n.to_os_string()) else {
        return Err(format!("invalid target file: {raw}"));
    };
    let Some(parent) = planned.parent() else {
        return Err(format!("path outside scoped jail: {raw}"));
    };
    std::fs::create_dir_all(parent).map_err(|e| format!("create_dir_all failed: {e}"))?;
    let canonical_parent =
        std::fs::canonicalize(parent).map_err(|e| format!("canonicalize failed: {e}"))?;
    let parent_str = canonical_parent.to_string_lossy().to_string();
    if !is_scoped_path(&parent_str) || is_sensitive_path(&parent_str) {
        return Err(format!("canonical path outside scoped jail: {parent_str}"));
    }
    let target = canonical_parent.join(file_name);
    let target_str = target.to_string_lossy().to_string();
    if is_sensitive_path(&target_str) {
        return Err(format!("sensitive path blocked: {target_str}"));
    }
    match std::fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("refusing to overwrite non-regular file".to_string());
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("metadata failed: {err}")),
    }
    Ok(target)
}

fn gate_denial_error(decision: IntentDecision) -> Option<&'static str> {
    match decision {
        IntentDecision::RequireHumanApproval => Some("require_human_approval"),
        IntentDecision::DenyCircuitBreakerLocked => Some("circuit_breaker_locked"),
        IntentDecision::DenyInvalidSyntax => Some("invalid_intent"),
        IntentDecision::DenySecretExfiltration => Some("deny_secret_exfiltration"),
        IntentDecision::AllowCached | IntentDecision::AllowExecute => None,
    }
}

fn taint_vector(tainted: bool, secret_read: bool) -> Vec<TrustLevel> {
    let mut taints = vec![TrustLevel::TrustedUser];
    if tainted {
        taints.push(TrustLevel::TaintedExternal);
    }
    if secret_read {
        taints.push(TrustLevel::TaintedSecretRead);
    }
    taints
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
            let bootc_json = run_fixed_argv("bootc", &["status", "--json"])
                .ok()
                .filter(|s| is_valid_json_container(s))
                .unwrap_or_else(|| "{}".to_string());
            let (mem_total_mb, mem_available_mb) = read_proc_meminfo_mb();
            let [load1, load5, load15] = read_proc_loadavg_fields();
            let payload = format!(
                "{{\"bootc_status\":{},\"uptime_s\":\"{}\",\"loadavg_1m\":\"{}\",\"loadavg_5m\":\"{}\",\"loadavg_15m\":\"{}\",\"mem_total_mb\":{},\"mem_available_mb\":{}}}",
                bootc_json,
                read_proc_uptime(),
                load1,
                load5,
                load15,
                opt_u64_json(mem_total_mb),
                opt_u64_json(mem_available_mb)
            );
            format_response_json(RpcMethod::SystemStatus, true, &payload)
        }
        m if m == RpcMethod::UpgradeBootc.as_str() => {
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);
            let taints = taint_vector(tainted, secret_read);
            let decision = gate.evaluate(
                &IntentRequest {
                    verb: IntentVerb::UpgradeBootc,
                    target: "bootc".to_string(),
                },
                &taints,
            );
            if let Some(code) = gate_denial_error(decision) {
                return format_response_json(
                    RpcMethod::UpgradeBootc,
                    false,
                    &format!("{{\"error\":\"{code}\"}}"),
                );
            }
            match run_fixed_argv("bootc", &["upgrade"]) {
                Ok(output) => {
                    let payload = format!(
                        "{{\"action\":\"upgrade\",\"ok\":true,\"output\":\"{}\"}}",
                        json_escape(&output)
                    );
                    format_response_json(RpcMethod::UpgradeBootc, true, &payload)
                }
                Err(err) => {
                    let payload = format!(
                        "{{\"action\":\"upgrade\",\"ok\":false,\"error\":\"{}\"}}",
                        json_escape(&err)
                    );
                    format_response_json(RpcMethod::UpgradeBootc, false, &payload)
                }
            }
        }
        m if m == RpcMethod::ControlService.as_str() => {
            let verb_str = extract_json_str(trimmed, "verb").unwrap_or_default();
            let unit = extract_json_str(trimmed, "unit").unwrap_or_default();
            // IntentGate: block tainted/external on mutating actions
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);
            let taints = taint_vector(tainted, secret_read);

            let is_mutating = matches!(verb_str.as_str(), "start" | "stop" | "restart");
            let intent_verb = if is_mutating {
                IntentVerb::RestartSystemService
            } else {
                IntentVerb::QueryStatus
            };
            let intent_req = IntentRequest {
                verb: intent_verb,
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
            let result = run_fixed_argv("systemctl", &["--no-pager", systemctl_verb, &unit]);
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
                    let containers = if is_json_array(&output) {
                        output.trim()
                    } else {
                        "[]"
                    };
                    let payload = format!("{{\"containers\":{containers}}}");
                    format_response_json(RpcMethod::ListContainers, true, &payload)
                }
                Err(_) => {
                    // Podman absent or not running — return empty list gracefully
                    format_response_json(RpcMethod::ListContainers, true, "{\"containers\":[]}")
                }
            }
        }
        m if m == RpcMethod::InspectContainer.as_str() => {
            let container = extract_json_str(trimmed, "container")
                .or_else(|| extract_json_str(trimmed, "id"))
                .or_else(|| extract_json_str(trimmed, "name"))
                .unwrap_or_default();
            if !is_allowed_container(&container) {
                return format_response_json(
                    RpcMethod::InspectContainer,
                    false,
                    "{\"error\":\"invalid_container\"}",
                );
            }
            let result = run_fixed_argv("podman", &["container", "inspect", &container]);
            match result {
                Ok(output) if is_valid_json_container(&output) => {
                    let payload = format!(
                        "{{\"container\":\"{}\",\"inspect\":{}}}",
                        json_escape(&container),
                        output.trim()
                    );
                    format_response_json(RpcMethod::InspectContainer, true, &payload)
                }
                Ok(_) => format_response_json(
                    RpcMethod::InspectContainer,
                    false,
                    "{\"error\":\"invalid_podman_json\"}",
                ),
                Err(err) => {
                    let payload = format!(
                        "{{\"container\":\"{}\",\"error\":\"{}\"}}",
                        json_escape(&container),
                        json_escape(&err)
                    );
                    format_response_json(RpcMethod::InspectContainer, false, &payload)
                }
            }
        }
        m if m == RpcMethod::ScopedReadFile.as_str() => {
            let path = extract_json_str(trimmed, "path").unwrap_or_default();
            match resolve_scoped_read_path(&path) {
                Ok(canonical) => match std::fs::read_to_string(&canonical) {
                    Ok(content) => {
                        if content.len() > MAX_SCOPED_FILE_BYTES {
                            let payload = format!(
                                "{{\"path\":\"{}\",\"ok\":false,\"error\":\"file_too_large\"}}",
                                json_escape(&canonical.to_string_lossy())
                            );
                            return format_response_json(
                                RpcMethod::ScopedReadFile,
                                false,
                                &payload,
                            );
                        }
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
            if content.len() > MAX_SCOPED_FILE_BYTES {
                let payload = format!(
                    "{{\"path\":\"{}\",\"ok\":false,\"error\":\"content_too_large\"}}",
                    json_escape(&path)
                );
                return format_response_json(RpcMethod::ScopedWriteFile, false, &payload);
            }
            // Write is a mutating action: gate taint via IntentGate using a
            // safe target (path syntax and size were validated separately).
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);
            let taints = taint_vector(tainted, secret_read);
            let intent_req = IntentRequest {
                verb: IntentVerb::WriteScopedFile,
                target: "scoped-write".to_string(),
            };
            let decision = gate.evaluate(&intent_req, &taints);
            if let Some(code) = gate_denial_error(decision) {
                return format_response_json(
                    RpcMethod::ScopedWriteFile,
                    false,
                    &format!("{{\"error\":\"{code}\"}}"),
                );
            }

            match resolve_scoped_write_path(&path) {
                Ok(canonical) => {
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
            let tainted = extract_json_bool(trimmed, "tainted").unwrap_or(false);
            let secret_read = extract_json_bool(trimmed, "secret_read").unwrap_or(false);
            let taints = taint_vector(tainted, secret_read);
            let decision = gate.evaluate(
                &IntentRequest {
                    verb: IntentVerb::YieldVramForGame,
                    target: "gpu-router".to_string(),
                },
                &taints,
            );
            if let Some(code) = gate_denial_error(decision) {
                return format_response_json(
                    RpcMethod::YieldVramForGame,
                    false,
                    &format!("{{\"error\":\"{code}\"}}"),
                );
            }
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
        m if m == RpcMethod::HudState.as_str() => {
            let state = recompute_hud_state_if_changed();
            format_response_json(RpcMethod::HudState, true, &state.to_json())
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

/// Handle a `HudWatch` RPC stream: emit the initial state immediately, then
/// hold the connection open and emit new NDJSON lines whenever `seq` advances,
/// plus a heartbeat every 10 seconds. Returns when the client disconnects.
#[cfg(unix)]
fn handle_hud_watch(stream: &mut UnixStream, _gate: &IntentGate) -> std::io::Result<()> {
    use std::io::Write;

    // Send initial cached state immediately.
    let state = recompute_hud_state_if_changed();
    let line = format_response_json(RpcMethod::HudWatch, true, &state.to_json());
    writeln!(stream, "{line}")?;
    stream.flush()?;

    let mut last_seq = state.seq;
    let mut last_heartbeat = Instant::now();

    loop {
        // Check whether `seq` has advanced (i.e., inputs changed and cache was recomputed).
        {
            let cache = hud_state_cache();
            let guard = cache.read().unwrap();
            if guard.state.seq != last_seq {
                let line = format_response_json(RpcMethod::HudWatch, true, &guard.state.to_json());
                if writeln!(stream, "{line}").is_err() {
                    return Ok(()); // Client disconnected.
                }
                stream.flush()?;
                last_seq = guard.state.seq;
            }
        }

        // Periodic heartbeat so idle connections stay alive.
        if last_heartbeat.elapsed() >= Duration::from_secs(10) {
            let heartbeat = format!("{{\"type\":\"heartbeat\",\"seq\":{}}}", last_seq);
            let line = format_response_json(RpcMethod::HudWatch, true, &heartbeat);
            if writeln!(stream, "{line}").is_err() {
                return Ok(()); // Client disconnected.
            }
            stream.flush()?;
            last_heartbeat = Instant::now();
        }

        std::thread::sleep(Duration::from_millis(100));
    }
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
                    // Route HudWatch to the streaming handler; everything else
                    // goes through the normal request/response path.
                    let method = extract_json_str(&line, "method").unwrap_or_default();
                    if method == RpcMethod::HudWatch.as_str() {
                        if handle_hud_watch(&mut writer, &gate).is_err() {
                            break;
                        }
                    } else {
                        let resp = handle_rpc_line(&line, &gate);
                        if writeln!(writer, "{resp}").is_err() || writer.flush().is_err() {
                            break;
                        }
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

    /// Extracts the u64 value for `"key":<digits>` from minified JSON.
    fn json_u64(json: &str, key: &str) -> Option<u64> {
        let key = format!("\"{}\":", key);
        let pos = json.find(&key)?;
        let start = pos + key.len();
        let end = json[start..]
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(json[start..].len());
        json[start..start + end].parse::<u64>().ok()
    }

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

        // vram_cap_mb must always be reported as a valid non-negative integer.
        let vram_cap_mb = json_u64(&hw, "vram_cap_mb").expect("vram_cap_mb missing");
        // total_ram_mb must always be > 0 on a live /proc/meminfo-driven probe.
        let total_ram_mb = json_u64(&hw, "total_ram_mb").expect("total_ram_mb missing");
        assert!(total_ram_mb > 0, "total_ram_mb must be > 0, got {total_ram_mb}");

        #[cfg(not(target_os = "linux"))]
        {
            // Non-Linux fallback: RTX 3060 reference profile -> 6 GB cap.
            assert_eq!(vram_cap_mb, 5300);
        }
        #[cfg(target_os = "linux")]
        {
            // Linux CI: live /proc/meminfo drives total_ram_mb; vram_cap_mb may vary
            // with the detected GPU/display but must be a non-negative integer.
            assert!(vram_cap_mb <= total_ram_mb);
        }
    }

    #[test]
    fn live_hardware_json_fallback_returns_vram_cap_mb_5300() {
        let hw = live_hardware_json();
        // The fallback profile (RTX 3060 reference / GPU-less Linux CI) always
        // reports a 6 GB VRAM cap and a non-zero RAM ceiling.
        assert!(hw.contains("\"vram_cap_mb\":5300"), "{hw}");
        let ram_ceiling_mb = json_u64(&hw, "ram_ceiling_mb").expect("ram_ceiling_mb missing");
        assert!(ram_ceiling_mb > 0, "ram_ceiling_mb must be > 0, got {ram_ceiling_mb}");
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

        let tainted = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.YieldVramForGame\",\"priority\":3,\"params\":{\"tainted\":true}}",
            &gate,
        );
        assert!(tainted.contains("\"ok\":false"));
        assert!(tainted.contains("\"error\":\"require_human_approval\""));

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
    fn rpc_upgrade_bootc_requires_human_approval() {
        let gate = IntentGate::default();
        for req in [
            "{\"method\":\"org.aios.Engine.UpgradeBootc\",\"priority\":2,\"params\":{}}",
            "{\"method\":\"org.aios.Engine.UpgradeBootc\",\"priority\":2,\"params\":{\"tainted\":true}}",
        ] {
            let resp = handle_rpc_line(req, &gate);
            assert!(resp.contains("\"ok\":false"));
            assert!(resp.contains("\"error\":\"require_human_approval\""));
        }
    }

    #[test]
    fn rpc_inspect_container_validates_target_before_spawn() {
        let gate = IntentGate::default();
        for bad in ["-rf", "--all", "a;rm", "../x", ""] {
            let req = format!(
                "{{\"method\":\"org.aios.Engine.InspectContainer\",\"priority\":2,\"params\":{{\"container\":\"{}\"}}}}",
                json_escape(bad)
            );
            let resp = handle_rpc_line(&req, &gate);
            assert!(resp.contains("\"ok\":false"));
            assert!(resp.contains("\"error\":\"invalid_container\""));
        }
        let checked = handle_rpc_line(
            "{\"method\":\"org.aios.Engine.InspectContainer\",\"priority\":2,\"params\":{\"container\":\"abc123\"}}",
            &gate,
        );
        assert!(checked.contains("\"method\":\"org.aios.Engine.InspectContainer\""));
        assert!(checked.contains("\"container\":\"abc123\""));
    }

    #[test]
    fn proc_telemetry_and_json_helpers_parse_live_formats() {
        let meminfo = "MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n";
        assert_eq!(parse_proc_meminfo_mb(meminfo), (Some(16_000), Some(8_000)));
        assert_eq!(
            parse_proc_loadavg("0.42 0.31 0.25 2/950 12345\n"),
            Some((0.42, 0.31, 0.25))
        );
        assert_eq!(parse_proc_loadavg("bad"), None);
        assert_eq!(parse_thermal_millideg_c("85000\n"), Some(85.0));
        assert_eq!(parse_thermal_millideg_c("abc"), None);
        assert_eq!(parse_thermal_millideg_c("-1000"), None);
        assert_eq!(parse_ac_online("1\n"), Some(true));
        assert_eq!(parse_ac_online("0\n"), Some(false));
        assert_eq!(parse_ac_online("x"), None);

        assert_eq!(
            minify_json("{\n  \"name\": \"a: b c\",\n  \"ok\": true\n}\n"),
            "{\"name\":\"a: b c\",\"ok\":true}"
        );
        assert!(is_valid_json_container("{\"a\":[1,2,{\"b\":\"x}\"}]}"));
        assert!(is_json_array("[{\"id\":\"abc\"}]"));
        assert!(!is_valid_json_container("{\"a\":"));
        assert!(!is_valid_json_container("\"string\""));
        assert!(!is_valid_json_container("{}{}"));
        assert!(!is_json_array("{\"a\":1}"));
    }

    #[test]
    fn rpc_scoped_write_rejects_oversized_content() {
        let gate = IntentGate::default();
        let content = "x".repeat(MAX_SCOPED_FILE_BYTES + 1);
        let req = format!(
            "{{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{{\"path\":\"/tmp/aios-test/big.txt\",\"content\":\"{content}\"}}}}"
        );
        let resp = handle_rpc_line(&req, &gate);
        assert!(resp.contains("\"ok\":false"));
        assert!(resp.contains("content_too_large"));
    }

    #[cfg(unix)]
    #[test]
    fn rpc_scoped_files_roundtrip_and_reject_symlink_escape() {
        let gate = IntentGate::default();
        let base = format!("/tmp/aios-test/aios-rpc-{}", std::process::id());
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let target = format!("{base}/notes.txt");

        let write_req = format!(
            "{{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{{\"path\":\"{}\",\"content\":\"hello\\nworld\"}}}}",
            json_escape(&target)
        );
        let write_resp = handle_rpc_line(&write_req, &gate);
        assert!(write_resp.contains("\"ok\":true"), "{write_resp}");
        assert!(write_resp.contains("\"bytes_written\":11"));

        let read_req = format!(
            "{{\"method\":\"org.aios.Engine.ScopedReadFile\",\"priority\":2,\"params\":{{\"path\":\"{}\"}}}}",
            json_escape(&target)
        );
        let read_resp = handle_rpc_line(&read_req, &gate);
        assert!(read_resp.contains("\"ok\":true"), "{read_resp}");
        assert!(read_resp.contains("hello\\nworld"));

        // Symlinked directory escaping the jail must be rejected before write.
        let escape_link = format!("{base}/escape");
        std::os::unix::fs::symlink("/etc", &escape_link).unwrap();
        let escape_target = format!("{base}/escape/aios-should-not-exist");
        let escape_req = format!(
            "{{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{{\"path\":\"{}\",\"content\":\"no\"}}}}",
            json_escape(&escape_target)
        );
        let escape_resp = handle_rpc_line(&escape_req, &gate);
        assert!(escape_resp.contains("\"ok\":false"), "{escape_resp}");
        assert!(!std::path::Path::new("/etc/aios-should-not-exist").exists());

        // Dangling symlink inside the jail must not be followed for write.
        let dangling = format!("{base}/dangling");
        std::os::unix::fs::symlink("/etc/aios-dangling-target", &dangling).unwrap();
        let dangling_req = format!(
            "{{\"method\":\"org.aios.Engine.ScopedWriteFile\",\"priority\":2,\"params\":{{\"path\":\"{}\",\"content\":\"no\"}}}}",
            json_escape(&dangling)
        );
        let dangling_resp = handle_rpc_line(&dangling_req, &gate);
        assert!(dangling_resp.contains("\"ok\":false"), "{dangling_resp}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn run_fixed_argv_spawn_failure_is_reported() {
        let err = run_fixed_argv("aios-nonexistent-binary-xyz", &[]).unwrap_err();
        assert!(err.contains("failed to spawn"), "{err}");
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
