use crate::{db, error::AppError, AppState};
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Algorithm, Argon2, Params, Version,
};
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, Method},
    middleware::Next,
    response::Response,
    Extension, Json,
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    net::SocketAddr,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const COOKIE: &str = "kinvps_session";
const MAX_FAILS: u32 = 5;
const FAIL_WINDOW: Duration = Duration::from_secs(15 * 60);

#[derive(Clone)]
pub struct AuthUser {
    #[allow(dead_code)]
    pub id: i64,
    pub username: String,
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn hasher() -> Argon2<'static> {
    // Argon2id, 46 MiB, t=2, p=1
    Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::new(47104, 2, 1, None).expect("valid argon2 params"))
}

pub fn hash_password(pw: &str) -> Result<String, AppError> {
    let salt = SaltString::generate(&mut OsRng);
    hasher()
        .hash_password(pw.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| AppError::Internal(e.to_string()))
}

fn verify_password(hash: &str, pw: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(p) => hasher().verify_password(pw.as_bytes(), &p).is_ok(),
        Err(_) => false,
    }
}

fn token_hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

/// CSRF defence in depth (on top of SameSite=Strict): state-changing requests and
/// WebSocket upgrades must carry an Origin header that matches the Host header.
pub fn check_origin(h: &HeaderMap, method: &Method) -> Result<(), AppError> {
    let upgrade = h.contains_key(header::UPGRADE);
    let safe = matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) && !upgrade;
    if safe {
        return Ok(());
    }
    let origin = h
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::Forbidden("Missing Origin header".into()))?;
    let host = h.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let o = origin.split_once("://").map(|(_, r)| r).unwrap_or(origin);
    if !host.is_empty() && o.eq_ignore_ascii_case(host) {
        Ok(())
    } else {
        Err(AppError::Forbidden("Cross-origin request blocked".into()))
    }
}

fn client_ip(st: &AppState, h: &HeaderMap, addr: SocketAddr) -> String {
    if st.cfg.trust_proxy {
        if let Some(v) = h.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            if let Some(first) = v.split(',').next() {
                let first = first.trim();
                if !first.is_empty() && first.len() < 64 {
                    return first.to_string();
                }
            }
        }
    }
    addr.ip().to_string()
}

fn check_limit(st: &AppState, ip: &str) -> Result<(), AppError> {
    let mut m = st.limiter.lock().unwrap_or_else(|e| e.into_inner());
    let state = m.get(ip).map(|(n, t)| (*n, t.elapsed()));
    match state {
        Some((_, el)) if el > FAIL_WINDOW => {
            m.remove(ip);
        }
        Some((n, _)) if n >= MAX_FAILS => return Err(AppError::TooMany),
        _ => {}
    }
    Ok(())
}

fn record_failure(st: &AppState, ip: &str) {
    let mut m = st.limiter.lock().unwrap_or_else(|e| e.into_inner());
    if m.len() > 10_000 {
        m.clear();
    }
    let e = m.entry(ip.to_string()).or_insert((0, Instant::now()));
    e.0 += 1;
}

fn clear_failures(st: &AppState, ip: &str) {
    st.limiter.lock().unwrap_or_else(|e| e.into_inner()).remove(ip);
}

#[derive(Deserialize)]
pub struct LoginReq {
    username: String,
    password: String,
}

pub async fn login(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(body): Json<LoginReq>,
) -> Result<(CookieJar, Json<Value>), AppError> {
    check_origin(&headers, &Method::POST)?;
    let ip = client_ip(&st, &headers, addr);
    check_limit(&st, &ip)?;

    let username = body.username.trim().to_string();
    if username.is_empty() || username.len() > 64 || body.password.is_empty() || body.password.len() > 1024 {
        return Err(AppError::BadLogin);
    }

    let dbh = st.db.clone();
    let uname = username.clone();
    let pw = body.password;
    let uid = tokio::task::spawn_blocking(move || -> Result<Option<i64>, AppError> {
        let row: Option<(i64, String)> = {
            let c = db::lock(&dbh);
            c.query_row("SELECT id, password_hash FROM users WHERE username = ?1", [&uname], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?
        };
        match row {
            Some((id, h)) => Ok(if verify_password(&h, &pw) { Some(id) } else { None }),
            None => {
                // equalise timing for unknown users
                let _ = hash_password(&pw);
                Ok(None)
            }
        }
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    let Some(uid) = uid else {
        record_failure(&st, &ip);
        db::audit(&st.db, &username, "login_failed", &ip);
        return Err(AppError::BadLogin);
    };

    clear_failures(&st, &ip);
    issue_session(&st, jar, uid, &username, &ip, "login")
}

/// Mints a session token, stores its hash and returns the signed-in cookie.
fn issue_session(
    st: &AppState,
    jar: CookieJar,
    uid: i64,
    username: &str,
    ip: &str,
    action: &str,
) -> Result<(CookieJar, Json<Value>), AppError> {
    let mut raw = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut raw);
    let token = URL_SAFE_NO_PAD.encode(raw);
    let ttl = st.cfg.session_ttl_hours;
    {
        let c = db::lock(&st.db);
        c.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![token_hash(&token), uid, now(), now() + ttl * 3600],
        )?;
    }
    db::audit(&st.db, username, action, ip);

    let cookie = Cookie::build((COOKIE, token))
        .http_only(true)
        .secure(st.cfg.cookie_secure)
        .same_site(SameSite::Strict)
        .path("/")
        .max_age(time::Duration::hours(ttl))
        .build();
    Ok((jar.add(cookie), Json(json!({ "ok": true, "username": username }))))
}

/* ---------------- first-run setup ---------------- */

#[derive(Deserialize)]
pub struct SetupReq {
    username: String,
    password: String,
}

/// Whether the panel still has no admin account (first run).
pub async fn setup_status(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let n: i64 = {
        let c = db::lock(&st.db);
        c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?
    };
    Ok(Json(json!({ "needed": n == 0 })))
}

/// Creates the first admin. Only reachable from the machine running the panel
/// (the desktop app and `http://localhost`), and only while no user exists.
pub async fn setup(
    State(st): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(body): Json<SetupReq>,
) -> Result<(CookieJar, Json<Value>), AppError> {
    check_origin(&headers, &Method::POST)?;
    let ip = client_ip(&st, &headers, addr);
    let local = match ip.parse::<std::net::IpAddr>() {
        Ok(ip) => ip.is_loopback(),
        Err(_) => false,
    };
    if !local {
        return Err(AppError::Forbidden(
            "First-run setup is only available from this computer. Use `kinvps adduser <name>` instead.".into(),
        ));
    }
    check_limit(&st, &ip)?;

    let username = body.username.trim().to_string();
    let password = body.password;
    if username.is_empty()
        || username.len() > 64
        || !username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(AppError::BadRequest("Username may only contain letters, digits, . _ -".into()));
    }
    if password.len() < 12 || password.len() > 1024 {
        return Err(AppError::BadRequest("Password must be at least 12 characters".into()));
    }

    let hash = {
        let pw = password.clone();
        tokio::task::spawn_blocking(move || hash_password(&pw))
            .await
            .map_err(|e| AppError::Internal(e.to_string()))??
    };
    let uid = {
        let c = db::lock(&st.db);
        let n: i64 = c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
        if n > 0 {
            return Err(AppError::BadRequest("Setup has already been completed".into()));
        }
        c.execute(
            "INSERT INTO users (username, password_hash, created_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![username, hash, now()],
        )?;
        c.last_insert_rowid()
    };
    db::audit(&st.db, &username, "admin_created", &ip);
    clear_failures(&st, &ip);
    issue_session(&st, jar, uid, &username, &ip, "login")
}

pub async fn logout(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    jar: CookieJar,
) -> Result<(CookieJar, Json<Value>), AppError> {
    if let Some(c) = jar.get(COOKIE) {
        let c2 = db::lock(&st.db);
        let _ = c2.execute("DELETE FROM sessions WHERE token_hash = ?1", [token_hash(c.value())]);
    }
    db::audit(&st.db, &user.username, "logout", "");
    let removal = Cookie::build((COOKIE, "")).path("/").build();
    Ok((jar.remove(removal), Json(json!({ "ok": true }))))
}

pub async fn me(Extension(user): Extension<AuthUser>) -> Json<Value> {
    Json(json!({ "username": user.username }))
}

/// Middleware protecting every management endpoint (REST + WebSocket).
pub async fn require_auth(
    State(st): State<AppState>,
    jar: CookieJar,
    mut req: Request,
    next: Next,
) -> Result<Response, AppError> {
    check_origin(req.headers(), req.method())?;
    let token = jar.get(COOKIE).map(|c| c.value().to_string()).ok_or(AppError::Unauthorized)?;
    let th = token_hash(&token);
    let row: Option<(i64, String, i64)> = {
        let c = db::lock(&st.db);
        c.query_row(
            "SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
            [&th],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
    };
    match row {
        Some((id, username, exp)) if exp > now() => {
            req.extensions_mut().insert(AuthUser { id, username });
            Ok(next.run(req).await)
        }
        Some(_) => {
            let c = db::lock(&st.db);
            let _ = c.execute("DELETE FROM sessions WHERE token_hash = ?1", [&th]);
            Err(AppError::Unauthorized)
        }
        None => Err(AppError::Unauthorized),
    }
}

/// `kinvps adduser <name>` / `kinvps passwd <name>`
pub fn cli_user(conn: &rusqlite::Connection, username: &str, create: bool) -> Result<(), String> {
    let p1 = rpassword::prompt_password("Password (min 12 chars): ").map_err(|e| e.to_string())?;
    let p2 = rpassword::prompt_password("Repeat password: ").map_err(|e| e.to_string())?;
    if p1 != p2 {
        return Err("passwords do not match".into());
    }
    if p1.len() < 12 {
        return Err("password must be at least 12 characters".into());
    }
    let hash = hash_password(&p1).map_err(|e| e.to_string())?;
    if create {
        conn.execute(
            "INSERT INTO users (username, password_hash, created_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![username, hash, now()],
        )
        .map_err(|e| e.to_string())?;
        println!("user '{username}' created");
    } else {
        let n = conn
            .execute("UPDATE users SET password_hash = ?1 WHERE username = ?2", rusqlite::params![hash, username])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err(format!("no such user '{username}'"));
        }
        conn.execute(
            "DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?1)",
            [username],
        )
        .map_err(|e| e.to_string())?;
        println!("password updated for '{username}' and its sessions were revoked");
    }
    Ok(())
}
