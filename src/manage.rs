use crate::{
    auth::AuthUser,
    db,
    error::AppError,
    ssh::{connect, exec_status},
    AppState,
};
use axum::{
    extract::Query,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

/// Runs one command on the VPS over SSH (stderr merged into stdout).
async fn run(st: &AppState, cmd: String) -> Result<(String, i32), AppError> {
    let cfg = st.cfg.clone();
    tokio::task::spawn_blocking(move || {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        exec_status(&sess, &cmd)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

/// Only letters, digits and . _ - @ : are allowed, so values are safe inside quotes.
fn safe_name(s: &str, max: usize) -> Result<&str, AppError> {
    let ok = !s.is_empty()
        && s.len() <= max
        && !s.starts_with('-')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@' | ':'));
    if ok {
        Ok(s)
    } else {
        Err(AppError::BadRequest("Invalid name".into()))
    }
}

/// Keeps only the last `max` bytes of a log, on a character boundary.
fn tail_text(s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let start = s.len() - max;
    let cut = s.char_indices().map(|(i, _)| i).find(|i| *i >= start).unwrap_or(0);
    s[cut..].to_string()
}

/* ---------------- services ---------------- */

pub async fn services_h(crate::servers::Srv(st): crate::servers::Srv) -> Result<Json<Value>, AppError> {
    let (out, code) = run(
        &st,
        "systemctl list-units --type=service --all --no-pager --no-legend --plain 2>&1".into(),
    )
    .await?;
    if code != 0 && out.trim().is_empty() {
        return Err(AppError::Ssh("systemctl failed on the server".into()));
    }
    let mut list = Vec::new();
    for l in out.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() < 4 || f[1] == "not-found" {
            continue;
        }
        list.push(json!({
            "name": f[0], "load": f[1], "active": f[2], "sub": f[3], "desc": f[4..].join(" ")
        }));
    }
    Ok(Json(json!({ "services": list })))
}

#[derive(Deserialize)]
pub struct SvcAct {
    name: String,
    action: String,
}

pub async fn service_action_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<SvcAct>,
) -> Result<Json<Value>, AppError> {
    let name = safe_name(&b.name, 120)?;
    if !name.ends_with(".service") {
        return Err(AppError::BadRequest("Not a service".into()));
    }
    if !matches!(b.action.as_str(), "start" | "stop" | "restart") {
        return Err(AppError::BadRequest("Unknown action".into()));
    }
    let (out, code) = run(&st, format!("systemctl {} '{}' 2>&1", b.action, name)).await?;
    db::audit(&st.db, &user.username, "service", &format!("{} {}", b.action, name));
    if code != 0 {
        return Err(AppError::BadRequest(format!("systemctl exited with {code}: {}", out.trim())));
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct SvcLogQ {
    name: String,
    lines: Option<u32>,
}

pub async fn service_log_h(crate::servers::Srv(st): crate::servers::Srv, Query(q): Query<SvcLogQ>) -> Result<Json<Value>, AppError> {
    let name = safe_name(&q.name, 120)?;
    let n = q.lines.unwrap_or(300).clamp(10, 3000);
    let (out, _) = run(&st, format!("journalctl -u '{}' -n {} --no-pager 2>&1", name, n)).await?;
    Ok(Json(json!({ "text": tail_text(out, 200_000) })))
}

/* ---------------- processes ---------------- */

pub async fn processes_h(crate::servers::Srv(st): crate::servers::Srv) -> Result<Json<Value>, AppError> {
    let (out, _) = run(
        &st,
        "ps -eo pid=,user:20=,pcpu=,pmem=,etimes=,args= --sort=-pcpu 2>&1 | head -n 60".into(),
    )
    .await?;
    let mut list = Vec::new();
    for l in out.lines() {
        let mut rest = l.trim_start();
        let mut f: Vec<&str> = Vec::new();
        for _ in 0..5 {
            match rest.split_once(char::is_whitespace) {
                Some((a, b)) => {
                    f.push(a);
                    rest = b.trim_start();
                }
                None => break,
            }
        }
        if f.len() < 5 {
            continue;
        }
        let cmd: String = rest.chars().take(160).collect();
        list.push(json!({
            "pid": f[0].parse::<u32>().unwrap_or(0),
            "user": f[1],
            "cpu": f[2].parse::<f64>().unwrap_or(0.0),
            "mem": f[3].parse::<f64>().unwrap_or(0.0),
            "age": f[4].parse::<u64>().unwrap_or(0),
            "cmd": cmd,
        }));
    }
    Ok(Json(json!({ "processes": list })))
}

#[derive(Deserialize)]
pub struct KillReq {
    pid: u32,
    signal: String,
}

pub async fn kill_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<KillReq>,
) -> Result<Json<Value>, AppError> {
    if b.pid < 2 {
        return Err(AppError::BadRequest("Refusing to signal PID 0/1".into()));
    }
    if !matches!(b.signal.as_str(), "TERM" | "KILL") {
        return Err(AppError::BadRequest("Unknown signal".into()));
    }
    let (out, code) = run(&st, format!("kill -{} {} 2>&1", b.signal, b.pid)).await?;
    db::audit(&st.db, &user.username, "kill", &format!("{} {}", b.signal, b.pid));
    if code != 0 {
        return Err(AppError::BadRequest(format!("kill failed: {}", out.trim())));
    }
    Ok(Json(json!({ "ok": true })))
}

/* ---------------- docker ---------------- */

pub async fn docker_list_h(crate::servers::Srv(st): crate::servers::Srv) -> Result<Json<Value>, AppError> {
    let (out, _) = run(
        &st,
        "command -v docker >/dev/null 2>&1 || { echo NO_DOCKER; exit 0; }; docker ps -a --format '{{json .}}' 2>&1".into(),
    )
    .await?;
    if out.trim() == "NO_DOCKER" {
        return Ok(Json(json!({ "available": false, "containers": [], "error": "Docker is not installed on the server" })));
    }
    let mut list = Vec::new();
    let mut errs: Vec<&str> = Vec::new();
    for l in out.lines() {
        if l.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(l) {
            Ok(v) if v.is_object() => list.push(json!({
                "id": v["ID"], "name": v["Names"], "image": v["Image"],
                "state": v["State"], "status": v["Status"], "ports": v["Ports"],
            })),
            _ => errs.push(l),
        }
    }
    let error = if errs.is_empty() { Value::Null } else { Value::String(errs.join("\n")) };
    Ok(Json(json!({ "available": true, "containers": list, "error": error })))
}

#[derive(Deserialize)]
pub struct DockerAct {
    id: String,
    action: String,
}

pub async fn docker_action_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<DockerAct>,
) -> Result<Json<Value>, AppError> {
    let id = safe_name(&b.id, 64)?;
    let sub = match b.action.as_str() {
        "start" => "start",
        "stop" => "stop",
        "restart" => "restart",
        "remove" => "rm -f",
        _ => return Err(AppError::BadRequest("Unknown action".into())),
    };
    let (out, code) = run(&st, format!("docker {} '{}' 2>&1", sub, id)).await?;
    db::audit(&st.db, &user.username, "docker", &format!("{} {}", b.action, id));
    if code != 0 {
        return Err(AppError::BadRequest(format!("docker failed: {}", out.trim())));
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct DockerLogQ {
    id: String,
    tail: Option<u32>,
}

pub async fn docker_logs_h(crate::servers::Srv(st): crate::servers::Srv, Query(q): Query<DockerLogQ>) -> Result<Json<Value>, AppError> {
    let id = safe_name(&q.id, 64)?;
    let n = q.tail.unwrap_or(300).clamp(10, 3000);
    let (out, _) = run(&st, format!("docker logs --tail {} '{}' 2>&1", n, id)).await?;
    Ok(Json(json!({ "text": tail_text(out, 200_000) })))
}
