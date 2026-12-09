use crate::{
    auth::{now, AuthUser},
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

/// Runs one command on the VPS; `read_timeout_ms` is how long SSH waits for output.
async fn run(st: &AppState, cmd: String, read_timeout_ms: u32) -> Result<(String, i32), AppError> {
    let cfg = st.cfg.clone();
    tokio::task::spawn_blocking(move || {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        sess.set_timeout(read_timeout_ms);
        exec_status(&sess, &cmd)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

/// Wraps a value in single quotes for the remote shell.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn tail_text(s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let start = s.len() - max;
    let cut = s.char_indices().map(|(i, _)| i).find(|i| *i >= start).unwrap_or(0);
    s[cut..].to_string()
}

/* ---------------- log viewer ---------------- */

#[derive(Deserialize)]
pub struct LogQ {
    src: String,
    path: Option<String>,
    lines: Option<u32>,
    grep: Option<String>,
}

fn source_cmd(src: &str, path: &str, n: u32) -> Result<String, AppError> {
    Ok(match src {
        "journal" => format!("journalctl -n {n} --no-pager"),
        "kinvps" => format!("journalctl -u kinvps -n {n} --no-pager"),
        "ssh" => format!("journalctl -u ssh -u sshd -n {n} --no-pager"),
        "caddy" => format!("journalctl -u caddy -n {n} --no-pager"),
        "docker" => format!("journalctl -u docker -n {n} --no-pager"),
        "auth" => format!("tail -n {n} /var/log/auth.log"),
        "syslog" => format!("tail -n {n} /var/log/syslog"),
        "nginx-access" => format!("tail -n {n} /var/log/nginx/access.log"),
        "nginx-error" => format!("tail -n {n} /var/log/nginx/error.log"),
        "file" => {
            let ok = path.starts_with('/')
                && path.len() <= 300
                && !path.contains("..")
                && path.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | '+' | '@' | ':'));
            if !ok {
                return Err(AppError::BadRequest("Invalid file path".into()));
            }
            format!("tail -n {n} -- {}", q(path))
        }
        _ => return Err(AppError::BadRequest("Unknown log source".into())),
    })
}

pub async fn logs_h(crate::servers::Srv(st): crate::servers::Srv, Query(p): Query<LogQ>) -> Result<Json<Value>, AppError> {
    let n = p.lines.unwrap_or(500).clamp(50, 2000);
    let path = p.path.unwrap_or_default();
    let grep = p.grep.unwrap_or_default();
    let grep = grep.trim();
    if grep.len() > 100 {
        return Err(AppError::BadRequest("Filter is too long".into()));
    }
    let cmd = if grep.is_empty() {
        source_cmd(&p.src, &path, n)?
    } else {
        format!("{} | grep -a -i -F -e {} | tail -n {}", source_cmd(&p.src, &path, 20000)?, q(grep), n)
    };
    let (out, _) = run(&st, cmd, 30_000).await?;
    Ok(Json(json!({ "text": tail_text(out, 400_000) })))
}

/* ---------------- saved command buttons ---------------- */

pub async fn cmds_list_h(crate::servers::Srv(st): crate::servers::Srv) -> Result<Json<Value>, AppError> {
    let rows = {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT id, name, command FROM saved_commands ORDER BY id")?;
        let it = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "name": r.get::<_, String>(1)?,
                "command": r.get::<_, String>(2)?,
            }))
        })?;
        let out = it.collect::<Result<Vec<_>, _>>()?;
        out
    };
    Ok(Json(json!({ "commands": rows })))
}

#[derive(Deserialize)]
pub struct NewCmd {
    name: String,
    command: String,
}

pub async fn cmds_create_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<NewCmd>,
) -> Result<Json<Value>, AppError> {
    let name = b.name.trim();
    let command = b.command.trim();
    if name.is_empty() || name.chars().count() > 60 {
        return Err(AppError::BadRequest("Name must be 1-60 characters".into()));
    }
    if command.is_empty() || command.len() > 2000 || command.contains('\0') {
        return Err(AppError::BadRequest("Command must be 1-2000 characters".into()));
    }
    let id = {
        let c = db::lock(&st.db);
        c.execute(
            "INSERT INTO saved_commands (name, command, created_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![name, command, now()],
        )?;
        c.last_insert_rowid()
    };
    db::audit(&st.db, &user.username, "cmd_add", name);
    Ok(Json(json!({ "ok": true, "id": id })))
}

#[derive(Deserialize)]
pub struct CmdId {
    id: i64,
}

pub async fn cmds_delete_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<CmdId>,
) -> Result<Json<Value>, AppError> {
    let n = {
        let c = db::lock(&st.db);
        c.execute("DELETE FROM saved_commands WHERE id = ?1", rusqlite::params![b.id])?
    };
    if n == 0 {
        return Err(AppError::NotFound("No such command".into()));
    }
    db::audit(&st.db, &user.username, "cmd_delete", &b.id.to_string());
    Ok(Json(json!({ "ok": true })))
}

pub async fn cmds_run_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<CmdId>,
) -> Result<Json<Value>, AppError> {
    let found: Option<(String, String)> = {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT name, command FROM saved_commands WHERE id = ?1")?;
        let mut rows = stmt.query(rusqlite::params![b.id])?;
        match rows.next()? {
            Some(r) => Some((r.get(0)?, r.get(1)?)),
            None => None,
        }
    };
    let (name, command) = found.ok_or_else(|| AppError::NotFound("No such command".into()))?;
    db::audit(&st.db, &user.username, "cmd_run", &name);
    let wrapped = format!("timeout 300 bash -c {} 2>&1", q(&command));
    let (out, code) = run(&st, wrapped, 320_000).await?;
    Ok(Json(json!({ "code": code, "output": tail_text(out, 200_000) })))
}
