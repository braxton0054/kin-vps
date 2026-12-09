use crate::{
    auth::{self, now, AuthUser, COOKIE},
    config::Config,
    db,
    error::AppError,
    AppState,
};
use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, Method},
    Extension, Json,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;

fn code_path(data_dir: &str) -> String {
    format!("{}/setup_code", data_dir.trim_end_matches('/'))
}

fn make_code() -> String {
    const A: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut raw = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    let chars: Vec<char> = raw.iter().map(|b| A[(*b as usize) % A.len()] as char).collect();
    chars
        .chunks(4)
        .map(|c| c.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-")
}

/// Called at startup. While no user exists, a one-time setup code is kept in the
/// data folder; whoever reads that file (the server owner) can create the admin account.
pub fn prepare(conn: &Connection, cfg: &Config) -> Result<(), String> {
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let path = code_path(&cfg.data_dir);
    if n > 0 {
        let _ = std::fs::remove_file(&path);
        return Ok(());
    }
    let code = match std::fs::read_to_string(&path) {
        Ok(s) if s.trim().len() >= 16 => s.trim().to_string(),
        _ => {
            let c = make_code();
            std::fs::write(&path, format!("{c}\n")).map_err(|e| format!("cannot write {path}: {e}"))?;
            db::restrict(&path, 0o600);
            c
        }
    };
    tracing::info!("FIRST-RUN SETUP: open the panel in your browser and create the admin account. Setup code: {code}");
    Ok(())
}

pub async fn status_h(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let n: i64 = {
        let c = db::lock(&st.db);
        c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?
    };
    Ok(Json(json!({ "needed": n == 0 })))
}

#[derive(Deserialize)]
pub struct SetupReq {
    /// One-time code for web/server installs. The desktop app omits it: only
    /// someone sitting at this machine can open its window.
    code: Option<String>,
    username: String,
    password: String,
}

pub async fn setup_h(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(b): Json<SetupReq>,
) -> Result<(CookieJar, Json<Value>), AppError> {
    auth::check_origin(&headers, &Method::POST)?;
    let ip = auth::client_ip(&st, &headers, addr);
    auth::check_limit(&st, &ip)?;

    let existing: i64 = {
        let c = db::lock(&st.db);
        c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?
    };
    if existing > 0 {
        return Err(AppError::BadRequest("Setup is already done. Please sign in.".into()));
    }

    // Web/server installs must prove ownership with the one-time code. The
    // desktop app runs on the user's own machine, so choosing the first
    // username/password in its window needs no code (and no .env).
    if !st.cfg.desktop {
        let expected = std::fs::read_to_string(code_path(&st.cfg.data_dir)).unwrap_or_default();
        let given = b.code.as_deref().unwrap_or("").trim().to_ascii_uppercase();
        if expected.trim().is_empty() || auth::token_hash(&given) != auth::token_hash(expected.trim()) {
            auth::record_failure(&st, &ip);
            db::audit(&st.db, "setup", "setup_failed", &ip);
            return Err(AppError::BadRequest("That setup code is not correct".into()));
        }
    }

    let username = b.username.trim().to_string();
    if username.len() < 3
        || username.len() > 32
        || !username.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(AppError::BadRequest("Username must be 3-32 characters: letters, digits, . _ -".into()));
    }
    if b.password.len() < 12 || b.password.len() > 1024 {
        return Err(AppError::BadRequest("Password must be at least 12 characters".into()));
    }

    let pw = b.password;
    let hash = tokio::task::spawn_blocking(move || auth::hash_password(&pw))
        .await
        .map_err(|e| AppError::Internal(e.to_string()))??;

    let uid = {
        let c = db::lock(&st.db);
        let n = c.execute(
            "INSERT INTO users (username, password_hash, created_at) \
             SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM users)",
            rusqlite::params![username, hash, now()],
        )?;
        if n == 0 {
            return Err(AppError::BadRequest("Setup is already done. Please sign in.".into()));
        }
        c.last_insert_rowid()
    };
    let _ = std::fs::remove_file(code_path(&st.cfg.data_dir));
    auth::clear_failures(&st, &ip);

    let mut raw = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    let token = URL_SAFE_NO_PAD.encode(raw);
    let ttl = st.cfg.session_ttl_hours;
    {
        let c = db::lock(&st.db);
        c.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![auth::token_hash(&token), uid, now(), now() + ttl * 3600],
        )?;
    }
    db::audit(&st.db, &username, "setup", &ip);

    let cookie = Cookie::build((COOKIE, token))
        .http_only(true)
        .secure(st.cfg.cookie_secure)
        .same_site(SameSite::Strict)
        .path("/")
        .max_age(time::Duration::hours(ttl))
        .build();
    Ok((jar.add(cookie), Json(json!({ "ok": true, "username": username }))))
}

#[derive(Deserialize)]
pub struct PwReq {
    current: String,
    new: String,
}

pub async fn password_h(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(b): Json<PwReq>,
) -> Result<Json<Value>, AppError> {
    let ip = auth::client_ip(&st, &headers, addr);
    auth::check_limit(&st, &ip)?;
    if b.new.len() < 12 || b.new.len() > 1024 {
        return Err(AppError::BadRequest("New password must be at least 12 characters".into()));
    }
    if b.new == b.current {
        return Err(AppError::BadRequest("The new password must be different".into()));
    }
    let old_hash: String = {
        let c = db::lock(&st.db);
        c.query_row("SELECT password_hash FROM users WHERE id = ?1", [user.id], |r| r.get(0))?
    };
    let (cur, newpw) = (b.current, b.new);
    let new_hash = tokio::task::spawn_blocking(move || -> Result<Option<String>, AppError> {
        if !auth::verify_password(&old_hash, &cur) {
            return Ok(None);
        }
        Ok(Some(auth::hash_password(&newpw)?))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let Some(new_hash) = new_hash else {
        auth::record_failure(&st, &ip);
        db::audit(&st.db, &user.username, "password_change_failed", &ip);
        return Err(AppError::BadRequest("Your current password is not correct".into()));
    };
    let keep = jar.get(COOKIE).map(|c| auth::token_hash(c.value())).unwrap_or_default();
    {
        let c = db::lock(&st.db);
        c.execute("UPDATE users SET password_hash = ?1 WHERE id = ?2", rusqlite::params![new_hash, user.id])?;
        c.execute(
            "DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2",
            rusqlite::params![user.id, keep],
        )?;
    }
    auth::clear_failures(&st, &ip);
    db::audit(&st.db, &user.username, "password_change", &ip);
    Ok(Json(json!({ "ok": true })))
}
