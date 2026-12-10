//! VPS-integrated browser: detect the web apps running on a server and open
//! them in the built-in browser.
//!
//! Detection (read-only, over SSH) finds Docker containers, Caddy sites and
//! plain listening ports on the selected server. Opening an app either goes
//! straight to its public domain (Caddy) or — for localhost/private apps —
//! through a tunnel this panel opens on its own machine:
//! `127.0.0.1:<local> --SSH direct-tcpip--> 127.0.0.1:<port> on the VPS`.
//! That is what makes a headless VPS's local web GUIs viewable here even
//! though nothing is exposed to the internet.
//!
//! Tunnel targets are therefore only ever loopback/private addresses on the
//! VPS, and both endpoints require a signed-in admin session.

use crate::{
    auth::AuthUser,
    db,
    error::AppError,
    servers,
    ssh::{connect, exec},
    AppState,
};
use axum::{
    extract::{Query, State},
    Extension, Json,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io,
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{Arc, Mutex},
};

/// Live tunnels: (server id, target host, target port) -> local port here.
pub type Tunnels = Arc<Mutex<HashMap<(i64, String, u16), u16>>>;

#[derive(Serialize, Clone, Debug, PartialEq)]
struct Svc {
    kind: String, // docker | caddy | listen
    label: String,
    detail: String,
    domain: Option<String>,
    vps_host: String,
    vps_port: u16,
}

const DISCOVER_CMD: &str = "\
echo '##DOCKER'; docker ps --format '{{.Names}}|{{.Image}}|{{.Ports}}|{{.Status}}' 2>/dev/null; \
echo '##SS'; ss -tlnp 2>/dev/null || ss -tln 2>/dev/null || netstat -tlnp 2>/dev/null; \
echo '##CADDY'; cat /etc/caddy/Caddyfile 2>/dev/null; \
echo '##END'";

/* ---------------- discovery parsing ---------------- */

fn port_after_colon(s: &str) -> Option<u16> {
    s.rsplit(':').next()?.trim().trim_end_matches(|c: char| c == ']' ).parse().ok()
}

/// Parses `docker ps` lines. Returns the apps plus exposed-only ports
/// ((container name, container port)) that need an inspect for the IP.
fn parse_docker(section: &str) -> (Vec<Svc>, Vec<(String, u16)>) {
    let mut out = Vec::new();
    let mut exposed_only = Vec::new();
    for line in section.lines() {
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() < 4 {
            continue;
        }
        let (name, _image, ports, status) = (parts[0].trim(), parts[1].trim(), parts[2].trim(), parts[3].trim());
        if name.is_empty() {
            continue;
        }
        for tok in ports.split(',').map(|t| t.trim()).filter(|t| !t.is_empty()) {
            let tok = tok.split('/').next().unwrap_or(tok); // drop /tcp
            if let Some((bind, container)) = tok.split_once("->") {
                if let (Some(host_port), Ok(cont_port)) = (port_after_colon(bind), container.parse::<u16>()) {
                    out.push(Svc {
                        kind: "docker".into(),
                        label: name.to_string(),
                        detail: format!("{status} · {host_port}→{cont_port}"),
                        domain: None,
                        vps_host: "127.0.0.1".into(),
                        vps_port: host_port,
                    });
                }
            } else if let Ok(p) = tok.parse::<u16>() {
                exposed_only.push((name.to_string(), p));
            }
        }
    }
    (out, exposed_only)
}

fn parse_ss(section: &str) -> Vec<Svc> {
    let mut out = Vec::new();
    for line in section.lines() {
        if !line.contains("LISTEN") && !line.starts_with("tcp") {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        // ss: State Recv-Q Send-Q Local Peer [users:(...)] — the local field is
        // the one followed by a ":*" peer.
        let mut local: Option<&str> = None;
        for w in fields.windows(2) {
            if w[1].ends_with(":*") && w[0].contains(':') {
                local = Some(w[0]);
                break;
            }
        }
        let Some(local) = local else { continue };
        let Some(port) = port_after_colon(local) else { continue };
        if port == 22 || port == 0 {
            continue; // the SSH connection itself
        }
        let bind = local.rsplitn(2, ':').nth(1).unwrap_or("").trim_matches(|c| c == '[' || c == ']');
        let vps_host = match bind {
            "" | "*" | "0.0.0.0" | "::" | "127.0.0.1" | "::1" | "localhost" => "127.0.0.1".to_string(),
            ip => ip.to_string(),
        };
        let process = line
            .split("((")
            .nth(1)
            .and_then(|s| s.split('"').nth(1))
            .map(|s| s.to_string());
        out.push(Svc {
            kind: "listen".into(),
            label: process.clone().unwrap_or_else(|| format!("port {port}")),
            detail: format!("listening on {local}"),
            domain: None,
            vps_host,
            vps_port: port,
        });
    }
    out
}

fn parse_caddy(text: &str) -> Vec<Svc> {
    let mut out = Vec::new();
    let mut domain: Option<String> = None;
    let mut depth = 0i32;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line == "}" {
            depth = (depth - 1).max(0);
            if depth == 0 {
                domain = None;
            }
            continue;
        }
        if line.ends_with('{') {
            // A site header sits at column 0 and opens depth 1; nested blocks
            // (handle, route, tls, ...) are indented and must not reset it.
            if depth == 0 && !raw.starts_with(|c: char| c.is_whitespace()) {
                domain = None;
                for tok in line.trim_end_matches('{').split(',') {
                    let tok = tok.trim().trim_start_matches("https://").trim_start_matches("http://");
                    let host = tok.split('/').next().unwrap_or(tok);
                    let host = host.split(':').next().unwrap_or(host).trim_matches(|c| c == '[' || c == ']');
                    if host.contains('.') && !host.contains('*') && !host.contains(' ') {
                        domain = Some(host.to_string());
                        break;
                    }
                }
            }
            depth += 1;
            continue;
        }
        let mut it = line.split_whitespace();
        if it.next() != Some("reverse_proxy") {
            continue;
        }
        for tok in it {
            if tok.starts_with('/') || tok.starts_with("unix/") {
                continue; // matcher path or unix socket upstream
            }
            let Some(port) = port_after_colon(tok) else { continue };
            let host = tok.rsplitn(2, ':').nth(1).unwrap_or("");
            let vps_host = match host {
                "" | "localhost" => "127.0.0.1".to_string(),
                h => h.to_string(),
            };
            out.push(Svc {
                kind: "caddy".into(),
                label: domain.clone().unwrap_or_else(|| format!("{host}:{port}")),
                detail: format!("Caddy → {tok}"),
                domain: domain.clone(),
                vps_host,
                vps_port: port,
            });
            break;
        }
    }
    out
}

fn rank(kind: &str) -> u8 {
    match kind {
        "caddy" => 3,
        "docker" => 2,
        _ => 1,
    }
}

/// Drops duplicates that point at the same VPS port, keeping the richest
/// description (Caddy domain beats Docker name beats bare listener).
fn merge(list: Vec<Svc>) -> Vec<Svc> {
    let mut out: Vec<Svc> = Vec::new();
    for svc in list {
        if let Some(ex) = out.iter_mut().find(|s| s.vps_host == svc.vps_host && s.vps_port == svc.vps_port) {
            let dom = svc.domain.clone().or_else(|| ex.domain.clone());
            if rank(&svc.kind) > rank(&ex.kind) {
                *ex = svc;
            }
            ex.domain = dom;
        } else {
            out.push(svc);
        }
    }
    out.sort_by(|a, b| {
        b.domain
            .is_some()
            .cmp(&a.domain.is_some())
            .then(rank(&b.kind).cmp(&rank(&a.kind)))
            .then(a.label.cmp(&b.label))
    });
    out
}

fn sections(out: &str) -> (String, String, String) {
    let (mut d, mut s, mut c, mut cur) = (String::new(), String::new(), String::new(), 0u8);
    for line in out.lines() {
        match line.trim() {
            "##DOCKER" => cur = 1,
            "##SS" => cur = 2,
            "##CADDY" => cur = 3,
            "##END" => cur = 4,
            _ => match cur {
                1 => d.push_str(line),
                2 => s.push_str(line),
                3 => c.push_str(line),
                _ => {}
            },
        }
        match cur {
            1 | 2 | 3 => {}
            _ => {}
        }
        // lines are consumed by the match above; rebuild with newlines:
        match cur {
            1 => d.push('\n'),
            2 => s.push('\n'),
            3 => c.push('\n'),
            _ => {}
        }
    }
    (d, s, c)
}

/* ---------------- API ---------------- */

#[derive(Deserialize)]
pub struct IdQ {
    pub server: Option<i64>,
}

fn resolved_id(st: &AppState, id: i64) -> Result<i64, AppError> {
    if id > 0 {
        return Ok(id);
    }
    let first: Option<i64> = {
        let c = db::lock(&st.db);
        c.query_row("SELECT id FROM servers ORDER BY id LIMIT 1", [], |r| r.get(0)).ok()
    };
    first.ok_or_else(|| AppError::NotFound("No servers yet - add one on the Servers page".into()))
}

pub async fn services_h(
    State(st): State<AppState>,
    Query(q): Query<IdQ>,
) -> Result<Json<serde_json::Value>, AppError> {
    let id = q.server.unwrap_or(0);
    let state = servers::state_for(&st, id)?;
    let (vps, dir) = (state.cfg.vps.clone(), state.cfg.data_dir.clone());

    let text = tokio::task::spawn_blocking(move || -> Result<String, AppError> {
        let sess = connect(&vps, &dir)?;
        exec(&sess, DISCOVER_CMD)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let (docker_txt, ss_txt, caddy_txt) = sections(&text);
    let (mut list, exposed) = parse_docker(&docker_txt);

    // Exposed-only containers: find their bridge IP so the tunnel can reach them.
    if !exposed.is_empty() {
        let mut names: Vec<String> = exposed.iter().map(|(n, _)| n.clone()).collect();
        names.dedup();
        let quoted: Vec<String> = names
            .iter()
            .filter(|n| n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')))
            .map(|n| format!("'{n}'"))
            .collect();
        if !quoted.is_empty() {
            let (vps2, dir2) = (state.cfg.vps.clone(), state.cfg.data_dir.clone());
            let cmd = format!(
                "for n in {}; do printf '%s ' \"$n\"; docker inspect -f '{{{{.NetworkSettings.IPAddress}}}}' \"$n\" 2>/dev/null; echo; done",
                quoted.join(" ")
            );
            if let Ok(ips) = tokio::task::spawn_blocking(move || -> Result<String, AppError> {
                let sess = connect(&vps2, &dir2)?;
                exec(&sess, &cmd)
            })
            .await
            {
                if let Ok(ips) = ips {
                    let ip_of: HashMap<String, String> = ips
                        .lines()
                        .filter_map(|l| {
                            let mut it = l.split_whitespace();
                            let n = it.next()?.to_string();
                            let ip = it.next()?.to_string();
                            ip.parse::<Ipv4Addr>().ok()?;
                            Some((n, ip))
                        })
                        .collect();
                    for (name, port) in &exposed {
                        if let Some(ip) = ip_of.get(name) {
                            list.push(Svc {
                                kind: "docker".into(),
                                label: name.clone(),
                                detail: format!("container {ip}:{port} (not published)"),
                                domain: None,
                                vps_host: ip.clone(),
                                vps_port: *port,
                            });
                        }
                    }
                }
            }
        }
    }

    list.extend(parse_caddy(&caddy_txt));
    list.extend(parse_ss(&ss_txt));
    let services = merge(list);
    Ok(Json(serde_json::json!({ "services": services })))
}

/* ---------------- tunnel ---------------- */

fn allowed_host(h: &str) -> bool {
    if h == "localhost" {
        return true;
    }
    match h.parse::<Ipv4Addr>() {
        Ok(ip) => ip.is_loopback() || ip.is_private(),
        Err(_) => false,
    }
}

 #[derive(Deserialize)]
 pub struct OpenReq {
     id: Option<i64>,
     host: String,
     port: u16,
 }

pub async fn open_h(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<OpenReq>,
) -> Result<Json<serde_json::Value>, AppError> {
    if b.port == 0 || !allowed_host(&b.host) {
        return Err(AppError::BadRequest(
            "Tunnels only open loopback or private addresses on the server".into(),
        ));
    }
    let id = resolved_id(&st, b.id.unwrap_or(0))?;
    let state = servers::state_for(&st, id)?;
    let key = (id, b.host.clone(), b.port);

    let local_port = {
        let mut map = st.gui.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = map.get(&key) {
            *p
        } else {
            let listener = TcpListener::bind("127.0.0.1:0")
                .map_err(|e| AppError::Internal(format!("cannot start tunnel listener: {e}")))?;
            let p = listener.local_addr().map_err(|e| AppError::Internal(e.to_string()))?.port();
            map.insert(key, p);
            let vps = state.cfg.vps.clone();
            let dir = state.cfg.data_dir.clone();
            let (host, port) = (b.host.clone(), b.port);
            std::thread::spawn(move || accept_loop(listener, vps, dir, host, port));
            p
        }
    };

    db::audit(
        &st.db,
        &user.username,
        "gui_open",
        &format!("{}:{} -> 127.0.0.1:{local_port}", b.host, b.port),
    );
    Ok(Json(serde_json::json!({
        "url": format!("http://127.0.0.1:{local_port}/"),
        "local_port": local_port,
    })))
}

fn accept_loop(listener: TcpListener, vps: crate::config::VpsConfig, dir: String, host: String, port: u16) {
    for stream in listener.incoming() {
        let Ok(local) = stream else { break };
        let (vps, dir, host) = (vps.clone(), dir.clone(), host.clone());
        std::thread::spawn(move || tunnel_conn(local, &vps, &dir, &host, port));
    }
}

fn tunnel_conn(mut local: TcpStream, vps: &crate::config::VpsConfig, dir: &str, host: &str, port: u16) {
    // NOTE: a two-thread blocking copy deadlocks with libssh2 — a blocked
    // channel read holds the session lock, so the writer thread can never
    // send the request. Pump both directions in one thread instead, with
    // the session in non-blocking mode (the standard ssh2 forwarding loop).
    let Ok(sess) = connect(vps, dir) else {
        tracing::debug!("tunnel: ssh connect failed");
        return;
    };
    let src = local
        .peer_addr()
        .map(|a| (a.ip().to_string(), a.port()))
        .unwrap_or_else(|_| ("127.0.0.1".to_string(), 0));
    let Ok(mut chan) = sess.channel_direct_tcpip(host, port, Some((&src.0, src.1))) else {
        tracing::debug!("tunnel: direct-tcpip to {host}:{port} failed");
        return;
    };
    sess.set_blocking(false);
    let _ = local.set_nodelay(true);
    let _ = local.set_nonblocking(true);
    tracing::debug!("tunnel: open {host}:{port}");

    use std::io::{Read, Write};
    let mut up: Vec<u8> = Vec::new(); // local -> channel pending
    let mut up_off = 0usize;
    let mut down: Vec<u8> = Vec::new(); // channel -> local pending
    let mut down_off = 0usize;
    let mut local_eof = false;
    let mut chan_eof = false;
    let mut buf = [0u8; 16384];
    let mut sent = 0u64;
    let mut received = 0u64;

    loop {
        let mut progressed = false;

        if !local_eof {
            match local.read(&mut buf) {
                Ok(0) => local_eof = true,
                Ok(n) => {
                    up.extend_from_slice(&buf[..n]);
                    progressed = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }
        while up_off < up.len() {
            match chan.write(&up[up_off..]) {
                Ok(0) => break,
                Ok(n) => {
                    up_off += n;
                    sent += n as u64;
                    progressed = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }
        if up_off == up.len() {
            up.clear();
            up_off = 0;
        }

        if !chan_eof {
            match chan.read(&mut buf) {
                Ok(0) => chan_eof = true,
                Ok(n) => {
                    down.extend_from_slice(&buf[..n]);
                    received += n as u64;
                    progressed = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => chan_eof = true,
            }
        }
        while down_off < down.len() {
            match local.write(&down[down_off..]) {
                Ok(0) => break,
                Ok(n) => {
                    down_off += n;
                    progressed = true;
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }
        if down_off == down.len() {
            down.clear();
            down_off = 0;
        }

        if (local_eof && up.is_empty()) || (chan_eof && down.is_empty()) {
            break;
        }
        if !progressed {
            std::thread::sleep(std::time::Duration::from_millis(3));
        }
    }
    let _ = chan.close();
    let _ = local.shutdown(std::net::Shutdown::Both);
    tracing::debug!("tunnel: close {host}:{port} sent={sent} received={received}");
}

/* ---------------- tests ---------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docker_published_and_exposed() {
        let txt = "web|nginx:alpine|0.0.0.0:8080->80/tcp, [::]:8080->80/tcp|Up 2 hours\n\
                   api|myapi:latest|127.0.0.1:9000->9000/tcp|Up 1 hour\n\
                   db|postgres:16|5432/tcp|Up 2 hours\n";
        let (list, exposed) = parse_docker(txt);
        // both publishes of "web" (v4 + v6) are listed; merge() dedupes them
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].label, "web");
        assert_eq!(list[0].vps_port, 8080);
        assert_eq!(list[2].vps_port, 9000);
        assert_eq!(exposed, vec![("db".to_string(), 5432)]);
    }

    #[test]
    fn ss_listeners() {
        let txt = "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n\
                   LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:((\"docker-proxy\",pid=12,fd=3))\n\
                   LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:((\"node\",pid=9,fd=8))\n\
                   LISTEN 0 4096 *:22 *:* users:((\"sshd\",pid=1,fd=3))\n";
        let list = parse_ss(txt);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].label, "docker-proxy");
        assert_eq!(list[0].vps_port, 8080);
        assert_eq!(list[1].vps_host, "127.0.0.1");
        assert_eq!(list[1].label, "node");
    }

    #[test]
    fn caddy_sites() {
        let txt = "example.com {\n\
                   \treverse_proxy localhost:3000\n\
                   }\n\
                   api.example.com, www.example.com {\n\
                   \thandle /api/* {\n\
                   \t\treverse_proxy 127.0.0.1:9001\n\
                   \t}\n\
                   }\n";
        let list = parse_caddy(txt);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].domain.as_deref(), Some("example.com"));
        assert_eq!(list[0].vps_port, 3000);
        assert_eq!(list[1].domain.as_deref(), Some("api.example.com"));
        assert_eq!(list[1].vps_port, 9001);
    }

    #[test]
    fn merge_prefers_caddy_and_domain() {
        let list = vec![
            Svc { kind: "docker".into(), label: "web".into(), detail: "Up".into(), domain: None, vps_host: "127.0.0.1".into(), vps_port: 8080 },
            Svc { kind: "caddy".into(), label: "example.com".into(), detail: "Caddy".into(), domain: Some("example.com".into()), vps_host: "127.0.0.1".into(), vps_port: 8080 },
            Svc { kind: "listen".into(), label: "node".into(), detail: "x".into(), domain: None, vps_host: "127.0.0.1".into(), vps_port: 3000 },
        ];
        let merged = merge(list);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].kind, "caddy");
        assert_eq!(merged[0].domain.as_deref(), Some("example.com"));
    }

    #[test]
    fn tunnel_hosts_restricted() {
        assert!(allowed_host("127.0.0.1"));
        assert!(allowed_host("localhost"));
        assert!(allowed_host("172.17.0.2"));
        assert!(!allowed_host("8.8.8.8"));
        assert!(!allowed_host("example.com"));
    }
}
