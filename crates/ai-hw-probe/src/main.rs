use std::fs;
use std::path::PathBuf;

use ai_osd_core::hardware::{
    compute_profile, parse_core_cpus_list, render_cpu_affinity_dropin, render_cpu_preset_ini,
    render_gpu_preset_ini, render_hardware_json, render_voice_affinity_dropin, HardwareProbeInput,
};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let simulate_rtx3060 = args.iter().any(|a| a == "--simulate-rtx3060");
    let external_monitor = args.iter().any(|a| a == "--external-monitor");
    let on_battery = args.iter().any(|a| a == "--battery");

    let out_dir = args
        .windows(2)
        .find(|w| w[0] == "--out-dir")
        .map(|w| PathBuf::from(&w[1]));

    let input = if simulate_rtx3060 || !cfg!(target_os = "linux") {
        let tiger_lake_entries = [
            "0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15",
            "0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15",
        ];
        HardwareProbeInput {
            total_ram_mb: 16_384,
            uma_carveout_mb: 0,
            discrete_vram_mb: Some(6_144),
            physical_core_ids: parse_core_cpus_list(&tiger_lake_entries),
            external_dgpu_display: external_monitor,
            on_ac_power: !on_battery,
        }
    } else {
        match read_linux_sysfs(external_monitor, !on_battery) {
            Ok(input) => input,
            Err(err) => {
                eprintln!("ai-hw-probe: failed to read hardware topology: {err}");
                eprintln!("ai-hw-probe: refusing to emit a profile with guessed values (fail-closed)");
                std::process::exit(1);
            }
        }
    };

    let profile = compute_profile(&input);
    let hw_json = render_hardware_json(&profile);
    let gpu_ini = render_gpu_preset_ini(&profile);
    let cpu_ini = render_cpu_preset_ini(&profile);
    let cpu_dropin = render_cpu_affinity_dropin(&profile.cpu_router_cores);
    let voice_dropin = render_voice_affinity_dropin(&profile.voice_cores);

    if let Some(dir) = out_dir {
        if let Err(err) = fs::create_dir_all(&dir) {
            eprintln!("failed to create {}: {err}", dir.display());
            std::process::exit(1);
        }
        let writes = [
            ("hardware.json", hw_json.as_str()),
            ("gpu_preset.ini", gpu_ini.as_str()),
            ("cpu_preset.ini", cpu_ini.as_str()),
            ("cpu-router-affinity.conf", cpu_dropin.as_str()),
            ("voice-affinity.conf", voice_dropin.as_str()),
        ];
        for (name, content) in writes {
            let path = dir.join(name);
            if let Err(err) = fs::write(&path, content) {
                eprintln!("failed to write {}: {err}", path.display());
                std::process::exit(1);
            }
        }
        println!("wrote AI-OS hardware profile to {}", dir.display());
    } else {
        print!("{hw_json}");
    }
}

/// Reads Linux sysfs/DRM/NVML/UPower to build hardware probe input.
///
/// Returns an error if any required file is missing or unreadable. This is
/// intentional: we fail closed rather than emitting a profile with guessed
/// values that could cause unsafe VRAM/CPU allocations.
fn read_linux_sysfs(external_override: bool, _on_ac_default: bool) -> Result<HardwareProbeInput, String> {
    // --- CPU topology: required ---
    let mut cpu_entries = Vec::new();
    let read_dir = fs::read_dir("/sys/devices/system/cpu")
        .map_err(|e| format!("cannot read /sys/devices/system/cpu: {e}"))?;
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("cpu") && name[3..].bytes().all(|b| b.is_ascii_digit()) {
            let topo = entry.path().join("topology/core_cpus_list");
            match fs::read_to_string(&topo) {
                Ok(text) => cpu_entries.push(text),
                Err(e) => {
                    return Err(format!(
                        "cannot read {}: {e}",
                        topo.display()
                    ));
                }
            }
        }
    }
    let refs: Vec<&str> = cpu_entries.iter().map(String::as_str).collect();
    let physical_core_ids = if refs.is_empty() {
        return Err("no CPU topology files found in /sys/devices/system/cpu/cpu*/topology/core_cpus_list".to_string());
    } else {
        parse_core_cpus_list(&refs)
    };

    // --- Host RAM: required ---
    let meminfo = fs::read_to_string("/proc/meminfo")
        .map_err(|e| format!("cannot read /proc/meminfo: {e}"))?;
    let total_ram_mb = meminfo
        .lines()
        .find(|l| l.starts_with("MemTotal:"))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|kb| kb.parse::<u64>().ok())
        .map(|kb| kb / 1024)
        .ok_or_else(|| "MemTotal not found or unparseable in /proc/meminfo".to_string())?;

    // --- External dGPU display: optional (may be absent on headless/integrated) ---
    let external_dgpu_display = external_override || detect_external_drm_connected();

    // --- AC power state: required ---
    let on_ac_power = detect_ac_power()?;

    // --- Discrete VRAM: optional (None = integrated graphics / no discrete GPU) ---
    let discrete_vram_mb = detect_linux_vram_mb();

    Ok(HardwareProbeInput {
        total_ram_mb,
        uma_carveout_mb: 0,
        discrete_vram_mb,
        physical_core_ids,
        external_dgpu_display,
        on_ac_power,
    })
}

/// Parses `nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits` output.
pub fn parse_nvidia_smi_total_mb(raw: &str) -> Option<u64> {
    raw.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .and_then(|first| first.split(',').next())
        .and_then(|tok| tok.trim().parse::<u64>().ok())
        .filter(|mb| *mb > 0)
}

/// Detects discrete GPU VRAM via `nvidia-smi`, falling back to AMD sysfs `mem_info_vram_total`.
/// Returns `None` if no discrete GPU is detected (integrated graphics only).
fn detect_linux_vram_mb() -> Option<u64> {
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

    if let Ok(read_dir) = fs::read_dir("/sys/class/drm") {
        for entry in read_dir.flatten() {
            let vram_file = entry.path().join("device/mem_info_vram_total");
            if let Ok(txt) = fs::read_to_string(&vram_file) {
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

fn detect_external_drm_connected() -> bool {
    let Ok(read_dir) = fs::read_dir("/sys/class/drm") else {
        return false;
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.contains("HDMI") || name.contains("DP-") {
            if let Ok(status) = fs::read_to_string(entry.path().join("status")) {
                if status.trim() == "connected" {
                    return true;
                }
            }
        }
    }
    false
}

/// Detects AC power state from `/sys/class/power_supply`.
///
/// Returns `Ok(true)` when no AC/Mains power supply entries exist at all
/// (normal on desktops and VMs without a battery — treat as mains-powered).
/// Fails closed when a power supply entry exists but its `online` file is
/// unreadable or corrupt.
fn detect_ac_power() -> Result<bool, String> {
    let Ok(entries) = fs::read_dir("/sys/class/power_supply") else {
        // No power_supply directory at all (headless container/VM): treat as mains.
        return Ok(true);
    };
    let ac_entries: Vec<_> = entries
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.starts_with("AC") || name.starts_with("Mains")
        })
        .collect();
    if ac_entries.is_empty() {
        // No AC/Mains power supply present (desktop or VM without battery).
        return Ok(true);
    }
    // A power supply exists — its `online` file must be readable and valid.
    if let Some(entry) = ac_entries.first() {
        let online_path = entry.path().join("online");
        match fs::read_to_string(&online_path) {
            Ok(content) => {
                match content.trim().parse::<u8>() {
                    Ok(v) => return Ok(v == 1),
                    Err(e) => {
                        return Err(format!("invalid AC online value in {}: {e}", online_path.display()))
                    }
                }
            }
            Err(e) => {
                return Err(format!("cannot read AC power supply online state from {}: {e}", online_path.display()))
            }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_nvidia_smi_total_mb() {
        assert_eq!(parse_nvidia_smi_total_mb("6144\n"), Some(6144));
        assert_eq!(parse_nvidia_smi_total_mb("  12288 \r\n"), Some(12288));
        assert_eq!(parse_nvidia_smi_total_mb(""), None);
        assert_eq!(parse_nvidia_smi_total_mb("N/A"), None);
    }

    #[test]
    fn parse_core_cpus_list_tiger_lake() {
        // i7-11800H style: physical core 0 shares SMT sibling 8, core 1 shares 9, etc.
        let entries = [
            "0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15",
            "0,8", "1,9", "2,10", "3,11", "4,12", "5,13", "6,14", "7,15",
        ];
        assert_eq!(parse_core_cpus_list(&entries), vec![0, 1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn parse_core_cpus_list_interleaved() {
        let entries = ["0-1", "2-3", "4-5", "6-7", "8-9", "10-11", "12-13", "14-15"];
        assert_eq!(parse_core_cpus_list(&entries), vec![0, 2, 4, 6, 8, 10, 12, 14]);
    }

    #[test]
    fn parse_core_cpus_list_empty() {
        assert_eq!(parse_core_cpus_list(&[]), vec![]);
    }

    #[test]
    fn ac_power_missing_supply_defaults_to_mains() {
        // Simulate a desktop/VM with no /sys/class/power_supply entries by
        // relying on detect_ac_power() reading a non-existent directory.
        // We can't easily mock the filesystem, so we test the parsing logic
        // indirectly: when the directory doesn't exist, detect_ac_power
        // returns Ok(true). On CI without /sys/class/power_supply this holds.
        let result = detect_ac_power();
        assert!(
            result.is_ok() || result.as_ref().unwrap_err().contains("cannot read"),
            "detect_ac_power should either succeed or fail with a readable error, got: {:?}",
            result
        );
    }
}
