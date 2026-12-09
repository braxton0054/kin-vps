use crate::{
    auth::{now, AuthUser},
    config::{VpsAuth, VpsConfig},
    db,
    error::AppError,
    ssh::{connect, exec},
    status, AppState,
};
use axum::{
    async_trait,
    extract::{FromRequestParts, State},
    http::request::Parts,
    Extension, Json,
};
use axum_extra::extract::CookieJar;
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const HOSTKEY_ALGOS: &str = "ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256,ssh-rsa";

struct Row {
    host: String,
    port: u16,
    user: String,
    auth: String,
    secret: String,
    passphrase: Option<String>,
    hk: Option<String>,
}

fn load(st: &AppState, id: i64) -> Option<Row> {
    let c = db::lock(&st.db);
    c.query_row(
        "SELECT host, port, username, auth, secret, passphrase, host_key_sha256 FROM servers WHERE id = ?1",
        [id],
        |r| {
            Ok(Row {
                host: r.get(0)?,
                port: r.get::<_, i64>(1)? as u16,
                user: r.get(2)?,
                auth: r.get(3)?,
                secret: r.get(4)?,
                passphrase: r.get(5)?,
                hk: r.get(6)?,
            })
        },
    )
    .ok()
}

/// The app state aimed at one server. Id 0 means "the first server added in the
/// UI". Servers only ever come from the database - .env is never a server source.
pub fn state_for(st: &AppState, id: i64) -> Result<AppState, AppError> {
    let id = if id <= 0 {
        let first: Option<i64> = {
            let c = db::lock(&st.db);
            c.query_row("SELECT id FROM servers ORDER BY id LIMIT 1", [], |r| r.get(0)).ok()
        };
        first.ok_or_else(|| AppError::NotFound("No servers yet - add one on the Servers page".into()))?
    } else {
        id
    };
    let r = load(st, id).ok_or_else(|| AppError::NotFound("That server no longer exists".into()))?;
    let vps = VpsConfig {
        host: r.host,
        port: r.port,
        user: r.user,
        auth: if r.auth == "key" {
            VpsAuth::KeyData { pem: r.secret, passphrase: r.passphrase }
        } else {
            VpsAuth::Password(r.secret)
        },
        host_key_tofu: r.hk.is_none(),
        host_key_sha256: r.hk,
        host_key_algo: HOSTKEY_ALGOS.to_string(),
        connect_timeout_secs: st.cfg.vps.connect_timeout_secs,
    };
    let mut cfg = (*st.cfg).clone();
    cfg.vps = vps;
    let mut s = st.clone();
    s.cfg = Arc::new(cfg);
    Ok(s)
}

/// Every server the panel knows: (id, name, host). Servers are configured in
/// the UI only, so there is no `.env` default entry here.
pub fn targets(st: &AppState) -> Vec<(i64, String, String)> {
    let mut t = Vec::new();
    let c = db::lock(&st.db);
    if let Ok(mut stmt) = c.prepare("SELECT id, name, host FROM servers ORDER BY id") {
        if let Ok(it) = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))) {
            t.extend(it.filter_map(|x| x.ok()));
        }
    }
    t
}
/// Extractor: the state for the server this request is aimed at
/// (`?server=ID` in the URL wins, otherwise the `kv_server` cookie, otherwise
/// the first server added in the UI).
pub struct Srv(pub AppState);

fn wanted_id(parts: &Parts) -> i64 {
    if let Some(q) = parts.uri.query() {
        for kv in q.split('&') {
            if let Some(v) = kv.strip_prefix("server=") {
                if let Ok(n) = v.parse::<i64>() {
                    return n;
                }
            }
        }
    }
    CookieJar::from_headers(&parts.headers)
        .get("kv_server")
        .and_then(|c| c.value().parse::<i64>().ok())
        .unwrap_or(0)
}

#[async_trait]
impl FromRequestParts<AppState> for Srv {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, st: &AppState) -> Result<Self, AppError> {
        Ok(Srv(state_for(st, wanted_id(parts))?))
    }
}

/* ---------------- API ---------------- */

pub async fn list_h(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let mut list = Vec::new();
    {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT id, name, host, port, username, auth FROM servers ORDER BY id")?;
        let it = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "host": r.get::<_, String>(2)?,
                "port": r.get::<_, i64>(3)?, "user": r.get::<_, String>(4)?, "auth": r.get::<_, String>(5)?,
            }))
        })?;
        for x in it {
            list.push(x?);
        }
    }
    Ok(Json(json!({ "servers": list })))
}

#[derive(Deserialize)]
pub struct NewServer {
    name: String,
    host: String,
    port: Option<u16>,
    user: String,
    auth: String,
    password: Option<String>,
    private_key: Option<String>,
    passphrase: Option<String>,
    host_key_sha256: Option<String>,
}

pub async fn create_h(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<NewServer>,
) -> Result<Json<Value>, AppError> {
    let bad = |m: &str| Err(AppError::BadRequest(m.into()));
    let name = b.name.trim();
    let host = b.host.trim();
    let uname = b.user.trim();
    let port = b.port.unwrap_or(22);
    if name.is_empty() || name.chars().count() > 60 {
        return bad("Name must be 1-60 characters");
    }
    if host.is_empty()
        || host.len() > 253
        || !host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '_'))
    {
        return bad("Host must be an IP address or hostname");
    }
    if port == 0 {
        return bad("Port must be 1-65535");
    }
    if uname.is_empty()
        || uname.len() > 64
        || !uname
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return bad("SSH user may only contain letters, digits, . _ -");
    }
    let (secret, passphrase) = match b.auth.as_str() {
        "password" => {
            let p = b.password.unwrap_or_default();
            if p.is_empty() || p.len() > 1000 {
                return bad("Enter the SSH password");
            }
            (p, None)
        }
        "key" => {
            let k = b.private_key.unwrap_or_default().replace("\r\n", "\n");
            if !k.contains("PRIVATE KEY") || k.len() > 20_000 {
                return bad("Paste the full private key, including the BEGIN and END lines");
            }
            let mut k = k.trim().to_string();
            k.push('\n');
            (k, b.passphrase.filter(|p| !p.is_empty()))
        }
        _ => return bad("Login must be 'password' or 'key'"),
    };
    let hk = b.host_key_sha256.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if hk.as_ref().map_or(false, |s| s.len() > 100) {
        return bad("Fingerprint is too long");
    }
    let id = {
        let c = db::lock(&st.db);
        c.execute(
            "INSERT INTO servers (name, host, port, username, auth, secret, passphrase, host_key_sha256, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![name, host, port as i64, uname, b.auth, secret, passphrase, hk, now()],
        )?;
        c.last_insert_rowid()
    };
    db::audit(&st.db, &user.username, "server_add", &format!("{name} ({host})"));
    Ok(Json(json!({ "ok": true, "id": id })))
}

#[derive(Deserialize)]
pub struct IdReq {
    id: i64,
}

pub async fn delete_h(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<IdReq>,
) -> Result<Json<Value>, AppError> {
    if b.id <= 0 {
        return Err(AppError::NotFound("No such server".into()));
    }
    let n = {
        let c = db::lock(&st.db);
        c.execute("DELETE FROM servers WHERE id = ?1", [b.id])?
    };
    if n == 0 {
        return Err(AppError::NotFound("No such server".into()));
    }
    db::audit(&st.db, &user.username, "server_delete", &b.id.to_string());
    Ok(Json(json!({ "ok": true })))
}

pub async fn test_h(State(st): State<AppState>, Json(b): Json<IdReq>) -> Result<Json<Value>, AppError> {
    let s = state_for(&st, b.id)?;
    let cfg = s.cfg.clone();
    let r = tokio::task::spawn_blocking(move || -> Result<String, AppError> {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        exec(&sess, "hostname; uname -sr; uptime -p 2>/dev/null")
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(Json(match r {
        Ok(info) => json!({ "ok": true, "info": info.trim() }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }))
}

fn offline(msg: String) -> Value {
    json!({ "online": false, "ssh_connected": false, "error": msg })
}

/// Live status of every server at once.
pub async fn overview_h(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let mut targets: Vec<(i64, String, String)> = Vec::new();
    {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT id, name, host FROM servers ORDER BY id")?;
        let it = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        for x in it {
            targets.push(x?);
        }
    }
    let jobs = targets.into_iter().map(|(id, name, host)| {
        let st = st.clone();
        async move {
            let stat = match state_for(&st, id) {
                Err(e) => offline(e.to_string()),
                Ok(s) => {
                    let cfg = s.cfg.clone();
                    let fut = tokio::task::spawn_blocking(move || -> Result<Value, AppError> {
                        let sess = connect(&cfg.vps, &cfg.data_dir)?;
                        let out = exec(&sess, status::CMD)?;
                        Ok(status::parse(&out))
                    });
                    match tokio::time::timeout(Duration::from_secs(25), fut).await {
                        Ok(Ok(Ok(v))) => v,
                        Ok(Ok(Err(e))) => offline(e.to_string()),
                        Ok(Err(e)) => offline(e.to_string()),
                        Err(_) => offline("timed out".into()),
                    }
                }
            };
            json!({ "id": id, "name": name, "host": host, "status": stat })
        }
    });
    let servers = join_all(jobs).await;
    Ok(Json(json!({ "servers": servers })))
}
