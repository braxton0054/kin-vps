//! Tailscale management for THIS machine — the computer running KINVPS.
//!
//! The panel/desktop app itself joins your tailnet, so servers that are only
//! reachable over Tailscale (100.x addresses, no public IP) can be added
//! under Servers and managed like any other host. Everything runs locally:
//! detection (`tailscale status`), install/update with the official
//! packages, sign-in (the one-time login URL is opened in KINVPS's own
//! built-in browser), auth-key sign-in, and disconnect.
//!
//! Nothing here touches a remote server; SSH credentials are never involved.

use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::Read as _,
    process::{Command, Stdio},
    sync::Mutex,
};

/// True after we started a background `tailscale up` sign-in flow.
static SIGNING_IN: Mutex<bool> = Mutex::new(false);

#[derive(Serialize, Debug, PartialEq)]
pub struct Peer {
    ip: String,
    host: String,
    user: String,
    os: String,
    active: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct TsInfo {
    installed: bool,
    version: Option<String>,
    connected: bool,
    needs_login: bool,
    signing_in: bool,
    ipv4: Option<String>,
    ipv6: Option<String>,
    computer: String,
    peers: Vec<Peer>,
}

fn first_token(s: &str) -> Option<String> {
    s.split_whitespace().next().map(str::to_string)
}

fn parse_peer_line(line: &str) -> Option<Peer> {
    let mut it = line.split_whitespace();
    let ip = it.next()?.to_string();
    if ip.parse::<std::net::IpAddr>().is_err() {
        return None;
    }
    Some(Peer {
        ip,
        host: it.next().unwrap_or("").to_string(),
        user: it.next().unwrap_or("").to_string(),
        os: it.next().unwrap_or("").to_string(),
        active: line.contains("active"),
    })
}

pub fn parse_status(ver: &str, status: &str, ip4: &str, ip6: &str, signing_in: bool) -> TsInfo {
    let version = first_token(ver.trim()).filter(|v| v.chars().next().map_or(false, |c| c.is_ascii_digit()));
    let ipv4 = first_token(ip4.trim()).filter(|v| v.parse::<std::net::Ipv4Addr>().is_ok());
    let ipv6 = first_token(ip6.trim()).filter(|v| v.parse::<std::net::Ipv6Addr>().is_ok());
    let low = status.to_ascii_lowercase();
    let needs_login =
        low.contains("logged out") || low.contains("needs login") || low.contains("not logged in") || low.contains("log in with:");
    let peers: Vec<Peer> = status.lines().filter_map(parse_peer_line).collect();
    TsInfo {
        installed: version.is_some(),
        connected: ipv4.is_some() && !needs_login,
        needs_login: needs_login && ipv4.is_none(),
        signing_in: signing_in && needs_login && ipv4.is_none(),
        version,
        ipv4,
        ipv6,
        computer: std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "this computer".to_string()),
        peers,
    }
}

fn run_local(args: &[&str]) -> Result<String, String> {
    let out = Command::new("tailscale")
        .args(args)
        .output()
        .map_err(|e| format!("cannot run tailscale: {e}"))?;
    Ok(format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

fn local_status() -> TsInfo {
    let ver = run_local(&["version"]).unwrap_or_default();
    if first_token(ver.trim()).map_or(true, |v| !v.chars().next().map_or(false, |c| c.is_ascii_digit())) {
        return TsInfo {
            installed: false,
            version: None,
            connected: false,
            needs_login: false,
            signing_in: false,
            ipv4: None,
            ipv6: None,
            computer: std::env::var("COMPUTERNAME")
                .or_else(|_| std::env::var("HOSTNAME"))
                .unwrap_or_else(|_| "this computer".to_string()),
            peers: vec![],
        };
    }
    let status = run_local(&["status"]).unwrap_or_default();
    let ip4 = run_local(&["ip", "-4"]).unwrap_or_default();
    let ip6 = run_local(&["ip", "-6"]).unwrap_or_default();
    let signing = *SIGNING_IN.lock().unwrap_or_else(|e| e.into_inner());
    let info = parse_status(&ver, &status, &ip4, &ip6, signing);
    if info.connected {
        *SIGNING_IN.lock().unwrap_or_else(|e| e.into_inner()) = false;
    }
    info
}

pub async fn status_h() -> Result<Json<Value>, crate::error::AppError> {
    let info = tokio::task::spawn_blocking(local_status).await.map_err(|e| crate::error::AppError::Internal(e.to_string()))?;
    Ok(Json(json!(info)))
}

#[cfg(target_os = "windows")]
fn install_local() -> Result<String, String> {
    // Official Windows installer, run quietly (it prompts for elevation).
    let url = "https://pkgs.tailscale.com/stable/tailscale-setup-latest.exe";
    let dir = std::env::temp_dir();
    let path = dir.join("tailscale-setup-latest.exe");
    let mut reader = ureq::get(url)
        .call()
        .map_err(|e| format!("download failed: {e}"))?
        .into_reader();
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).map_err(|e| format!("download failed: {e}"))?;
    std::fs::write(&path, &bytes).map_err(|e| format!("cannot write installer: {e}"))?;
    let status = Command::new(&path)
        .args(["/quiet", "/norestart"])
        .status()
        .map_err(|e| format!("installer could not start: {e}"))?;
    if !status.success() {
        return Err(format!("installer exited with {status}"));
    }
    // The service may need a few seconds to appear on PATH.
    for _ in 0..10 {
        if let Ok(v) = run_local(&["version"]) {
            return Ok(v);
        }
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
    Err("installed, but `tailscale version` still does not respond — try reopening the app".into())
}

#[cfg(target_os = "linux")]
fn install_local() -> Result<String, String> {
    let out = Command::new("sh")
        .arg("-c")
        .arg("curl -fsSL https://tailscale.com/install.sh | sh")
        .output()
        .map_err(|e| format!("cannot run installer: {e}"))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if !out.status.success() {
        return Err(format!("installer failed: {}", text.trim().chars().take(300).collect::<String>()));
    }
    Ok(run_local(&["version"]).unwrap_or_default())
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn install_local() -> Result<String, String> {
    Err("automatic install is supported on Windows and Linux — install Tailscale from tailscale.com/download, then reopen this page".into())
}

#[derive(Deserialize)]
pub struct LoginReq {
    pub authkey: Option<String>,
}

fn extract_url(text: &str) -> Option<String> {
    let start = text.find("https://")?;
    let rest = &text[start..];
    let end = rest.find(|c: char| c.is_whitespace() || c == '"' || c == '\'').unwrap_or(rest.len());
    Some(rest[..end].trim_end_matches(|c| c == '.' || c == ',' || c == ')').to_string())
}

pub async fn install_h() -> Result<Json<Value>, crate::error::AppError> {
    let out = tokio::task::spawn_blocking(install_local)
        .await
        .map_err(|e| crate::error::AppError::Internal(e.to_string()))?
        .map_err(crate::error::AppError::BadRequest)?;
    let version = first_token(out.trim()).filter(|v| v.chars().next().map_or(false, |c| c.is_ascii_digit()));
    Ok(Json(json!({ "ok": true, "version": version })))
}

pub async fn update_h() -> Result<Json<Value>, crate::error::AppError> {
    // The official installers upgrade in place when one is already present.
    install_h().await
}

pub async fn login_h(Json(b): Json<LoginReq>) -> Result<Json<Value>, crate::error::AppError> {
    use crate::error::AppError;
    if let Some(key) = b.authkey.as_deref().filter(|k| !k.trim().is_empty()) {
        let key = key.trim();
        if key.len() > 200 || !key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) {
            return Err(AppError::BadRequest("That does not look like a Tailscale auth key".into()));
        }
        let key_owned = key.to_string();
        let out = tokio::task::spawn_blocking(move || run_local(&["up", &format!("--authkey={key_owned}"), "--accept-dns=true"]))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))?
            .map_err(AppError::BadRequest)?;
        return Ok(Json(json!({ "ok": true, "output": out.trim().chars().take(400).collect::<String>() })));
    }

    // Interactive sign-in on THIS machine: start `tailscale up` in the
    // background (Windows: detached; the login link also enters the service
    // log) and read back the one-time URL for the embedded browser.
    let out = tokio::task::spawn_blocking(|| -> Result<String, String> {
        *SIGNING_IN.lock().unwrap_or_else(|e| e.into_inner()) = true;
        let log = std::env::temp_dir().join("kinvps-ts-up.log");
        let _ = std::fs::remove_file(&log);
        let file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&log)
            .map_err(|e| format!("cannot create log file: {e}"))?;
        let mut cmd = Command::new("tailscale");
        cmd.args(["up", "--accept-dns=true"])
            .stdin(Stdio::null())
            .stdout(Stdio::from(file.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(file));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0000_0008); // DETACHED_PROCESS
        }
        cmd.spawn().map_err(|e| format!("cannot start tailscale up: {e}"))?;
        std::thread::sleep(std::time::Duration::from_secs(4));
        std::fs::read_to_string(&log).map_err(|e| format!("cannot read login output: {e}"))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
    .map_err(AppError::BadRequest)?;

    match extract_url(&out) {
        Some(url) => Ok(Json(json!({ "ok": true, "auth_url": url }))),
        None => Ok(Json(json!({
            "ok": false,
            "error": format!("Tailscale did not print a login link: {}", out.trim().chars().take(300).collect::<String>()),
        }))),
    }
}

pub async fn down_h() -> Result<Json<Value>, crate::error::AppError> {
    let out = tokio::task::spawn_blocking(|| run_local(&["down"]))
        .await
        .map_err(|e| crate::error::AppError::Internal(e.to_string()))?
        .map_err(crate::error::AppError::BadRequest)?;
    let _ = out;
    *SIGNING_IN.lock().unwrap_or_else(|e| e.into_inner()) = false;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connected_parse() {
        let t = parse_status(
            "1.82.0\n",
            "100.64.1.2\tmyhost\tuser@github\tlinux\t-\n100.64.1.3\tlaptop\tuser@github\tlinux\tactive; relay \"nyc\"\n",
            "100.64.1.2\n",
            "fd7a:115c:a1e0::1\n",
            false,
        );
        assert!(t.installed);
        assert_eq!(t.version.as_deref(), Some("1.82.0"));
        assert!(t.connected);
        assert!(!t.needs_login);
        assert_eq!(t.ipv4.as_deref(), Some("100.64.1.2"));
        assert_eq!(t.peers.len(), 2);
        assert!(t.peers[1].active);
        assert_eq!(t.peers[0].host, "myhost");
    }

    #[test]
    fn logged_out_parse() {
        let t = parse_status(
            "1.82.0\n",
            "Logged out.\nLog in with: https://login.tailscale.com/a/abc123\n",
            "",
            "",
            true,
        );
        assert!(t.installed);
        assert!(!t.connected);
        assert!(t.needs_login);
        assert!(t.signing_in);
        assert!(t.peers.is_empty());
    }

    #[test]
    fn not_installed_parse() {
        let t = parse_status("", "command not found", "", "", false);
        assert!(!t.installed);
        assert!(!t.connected);
    }

    #[test]
    fn url_extract() {
        assert_eq!(
            extract_url("To authenticate, visit:\n\n\thttps://login.tailscale.com/a/xyz789\n").as_deref(),
            Some("https://login.tailscale.com/a/xyz789")
        );
        assert_eq!(extract_url("no url here"), None);
    }
}
