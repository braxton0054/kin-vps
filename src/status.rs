use crate::{
    auth::now,
    error::AppError,
    ssh::{connect, exec},
};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;

pub const CMD: &str = "echo '#stat1'; head -n1 /proc/stat; echo '#net1'; cat /proc/net/dev; sleep 1; \
echo '#stat2'; head -n1 /proc/stat; echo '#net2'; cat /proc/net/dev; \
echo '#mem'; cat /proc/meminfo; echo '#df'; df -P /; echo '#up'; cat /proc/uptime; \
echo '#load'; cat /proc/loadavg; echo '#host'; hostname; \
echo '#os'; grep PRETTY_NAME /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d '\"'; \
echo '#kernel'; uname -r; echo '#arch'; uname -m";

pub async fn handler(crate::servers::Srv(st): crate::servers::Srv) -> Result<Json<Value>, AppError> {
    let cfg = st.cfg.clone();
    let res = tokio::task::spawn_blocking(move || -> Result<Value, AppError> {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        let out = exec(&sess, CMD)?;
        Ok(parse(&out))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;

    Ok(Json(match res {
        Ok(v) => v,
        Err(AppError::Unreachable(m)) => {
            json!({ "online": false, "ssh_connected": false, "error": m, "checked_at": now() })
        }
        Err(e) => json!({ "online": true, "ssh_connected": false, "error": e.to_string(), "checked_at": now() }),
    }))
}

fn sections(out: &str) -> HashMap<&str, Vec<&str>> {
    let mut m: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut cur: Option<&str> = None;
    for line in out.lines() {
        if let Some(name) = line.strip_prefix('#') {
            let name = name.trim();
            m.entry(name).or_default();
            cur = Some(name);
        } else if let Some(c) = cur {
            if let Some(v) = m.get_mut(c) {
                v.push(line);
            }
        }
    }
    m
}

fn cpu_times(line: &str) -> Option<(u64, u64)> {
    let v: Vec<u64> = line.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
    if v.len() < 5 {
        return None;
    }
    let idle = v[3] + v[4];
    let total: u64 = v.iter().take(8).sum();
    Some((total, idle))
}

fn cpu_pct(a: &str, b: &str) -> Option<f64> {
    let (t1, i1) = cpu_times(a)?;
    let (t2, i2) = cpu_times(b)?;
    let dt = t2.saturating_sub(t1);
    if dt == 0 {
        return None;
    }
    let di = i2.saturating_sub(i1);
    Some((100.0 * (1.0 - di as f64 / dt as f64)).clamp(0.0, 100.0))
}

fn net_totals(lines: &[&str]) -> (u64, u64) {
    let (mut rx, mut tx) = (0u64, 0u64);
    for l in lines {
        if let Some((iface, rest)) = l.split_once(':') {
            if iface.trim() == "lo" {
                continue;
            }
            let f: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            if f.len() >= 9 {
                rx += f[0];
                tx += f[8];
            }
        }
    }
    (rx, tx)
}

fn meminfo(lines: &[&str], key: &str) -> Option<u64> {
    lines
        .iter()
        .find(|l| l.starts_with(key))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|v| v.parse().ok())
}

pub fn parse(out: &str) -> Value {
    let s = sections(out);
    let first = |k: &str| s.get(k).and_then(|l| l.first()).copied();
    let empty: Vec<&str> = Vec::new();

    let cpu = match (first("stat1"), first("stat2")) {
        (Some(a), Some(b)) => cpu_pct(a, b),
        _ => None,
    };

    let (rx1, tx1) = net_totals(s.get("net1").unwrap_or(&empty));
    let (rx2, tx2) = net_totals(s.get("net2").unwrap_or(&empty));

    let mem_lines = s.get("mem").unwrap_or(&empty);
    let mem_total = meminfo(mem_lines, "MemTotal:");
    let mem_avail = meminfo(mem_lines, "MemAvailable:");
    let (mem_used, mem_pct) = match (mem_total, mem_avail) {
        (Some(t), Some(a)) if t > 0 => {
            let used = t.saturating_sub(a);
            (Some(used), Some(100.0 * used as f64 / t as f64))
        }
        _ => (None, None),
    };

    let (mut disk_total, mut disk_used, mut disk_pct) = (None, None, None);
    if let Some(l) = s.get("df").and_then(|v| v.iter().rev().find(|l| !l.trim().is_empty())) {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() >= 5 {
            if let (Ok(t), Ok(u)) = (f[1].parse::<u64>(), f[2].parse::<u64>()) {
                disk_total = Some(t);
                disk_used = Some(u);
                if t > 0 {
                    disk_pct = Some(100.0 * u as f64 / t as f64);
                }
            }
        }
    }

    let (swap_total, swap_free) = match (meminfo(mem_lines, "SwapTotal:"), meminfo(mem_lines, "SwapFree:")) {
        (Some(t), Some(f)) => (Some(t), Some(t - f)),
        _ => (None, None),
    };
    let uptime = first("up").and_then(|l| l.split_whitespace().next()).and_then(|v| v.parse::<f64>().ok());
    let load = first("load").map(|l| l.split_whitespace().take(3).collect::<Vec<_>>().join(" "));
    let host = first("host").map(|h| h.trim().to_string());

    json!({
        "online": true,
        "ssh_connected": true,
        "error": null,
        "hostname": host,
        "cpu_percent": cpu,
        "mem_total_kb": mem_total,
        "mem_used_kb": mem_used,
        "mem_percent": mem_pct,
        "disk_total_kb": disk_total,
        "disk_used_kb": disk_used,
        "disk_percent": disk_pct,
        "net_rx_bps": rx2.saturating_sub(rx1),
        "net_tx_bps": tx2.saturating_sub(tx1),
        "uptime_secs": uptime,
        "load": load,
        "os": first("os").map(|s| s.trim().to_string()),
        "kernel": first("kernel").map(|s| s.trim().to_string()),
        "arch": first("arch").map(|s| s.trim().to_string()),
        "swap_total_kb": swap_total,
        "swap_used_kb": swap_free,
        "checked_at": now(),
    })
}
