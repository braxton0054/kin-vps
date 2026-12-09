use crate::{
    auth::{now, AuthUser},
    config::AlertConfig,
    db,
    error::AppError,
    servers,
    ssh::{connect, exec},
    status, AppState,
};
use axum::{extract::State, Extension, Json};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::time::{interval, MissedTickBehavior};

impl AlertConfig {
    pub fn telegram_ready(&self) -> bool {
        self.telegram_token.is_some() && self.telegram_chat.is_some()
    }
    pub fn mail_ready(&self) -> bool {
        self.smtp_host.is_some() && self.mail_from.is_some() && self.mail_to.is_some()
    }
}

/* ---------------- settings saved in the web UI ---------------- */

/// What the Alerts page saves. Anything left empty falls back to the .env value.
#[derive(Serialize, Deserialize, Default)]
struct Stored {
    telegram_token: Option<String>,
    telegram_chat: Option<String>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    smtp_user: Option<String>,
    smtp_pass: Option<String>,
    mail_from: Option<String>,
    mail_to: Option<String>,
    check_secs: Option<u64>,
    cpu: Option<f64>,
    mem: Option<f64>,
    disk: Option<f64>,
    cooldown_min: Option<i64>,
    failed_logins: Option<i64>,
    notify_login: Option<bool>,
}

fn load_stored(st: &AppState) -> Stored {
    let c = db::lock(&st.db);
    let json: Option<String> = c
        .query_row("SELECT value FROM settings WHERE key = 'alerts'", [], |r| r.get(0))
        .ok();
    json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default()
}

fn save_stored(st: &AppState, s: &Stored) -> Result<(), AppError> {
    let j = serde_json::to_string(s).map_err(|e| AppError::Internal(e.to_string()))?;
    let c = db::lock(&st.db);
    c.execute(
        "INSERT INTO settings (key, value) VALUES ('alerts', ?1) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [j],
    )?;
    Ok(())
}

/// The alert settings in effect right now: values saved in the UI win over .env.
pub fn current(st: &AppState) -> AlertConfig {
    let s = load_stored(st);
    let mut a = st.cfg.alerts.clone();
    fn text(dst: &mut Option<String>, v: Option<String>) {
        if let Some(v) = v {
            *dst = if v.trim().is_empty() { None } else { Some(v) };
        }
    }
    text(&mut a.telegram_token, s.telegram_token);
    text(&mut a.telegram_chat, s.telegram_chat);
    text(&mut a.smtp_host, s.smtp_host);
    text(&mut a.smtp_user, s.smtp_user);
    text(&mut a.smtp_pass, s.smtp_pass);
    text(&mut a.mail_from, s.mail_from);
    text(&mut a.mail_to, s.mail_to);
    if let Some(v) = s.smtp_port {
        a.smtp_port = v;
    }
    if let Some(v) = s.check_secs {
        a.check_secs = v;
    }
    if let Some(v) = s.cpu {
        a.cpu = v;
    }
    if let Some(v) = s.mem {
        a.mem = v;
    }
    if let Some(v) = s.disk {
        a.disk = v;
    }
    if let Some(v) = s.cooldown_min {
        a.cooldown_min = v;
    }
    if let Some(v) = s.failed_logins {
        a.failed_logins = v;
    }
    if let Some(v) = s.notify_login {
        a.notify_login = v;
    }
    a
}

/* ---------------- sending ---------------- */

fn send_telegram(token: &str, chat: &str, text: &str) -> Result<(), String> {
    let tls = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
    let agent = ureq::AgentBuilder::new()
        .tls_connector(Arc::new(tls))
        .timeout(Duration::from_secs(15))
        .build();
    let url = format!("https://api.telegram.org/bot{token}/sendMessage");
    match agent.post(&url).send_form(&[("chat_id", chat), ("text", text)]) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, resp)) => {
            Err(format!("Telegram answered {code}: {}", resp.into_string().unwrap_or_default()))
        }
        // never let the bot token leak into logs or the audit table
        Err(e) => Err(e.to_string().replace(token, "***")),
    }
}

fn send_mail(a: &AlertConfig, subject: &str, body: &str) -> Result<(), String> {
    use lettre::{transport::smtp::authentication::Credentials, Message, SmtpTransport, Transport};
    let host = a.smtp_host.as_deref().unwrap_or_default();
    let msg = Message::builder()
        .from(
            a.mail_from.as_deref().unwrap_or_default().parse()
                .map_err(|_| "The From address is not a valid email address".to_string())?,
        )
        .to(
            a.mail_to.as_deref().unwrap_or_default().parse()
                .map_err(|_| "The To address is not a valid email address".to_string())?,
        )
        .subject(format!("[KIN VPS] {subject}"))
        .body(body.to_string())
        .map_err(|e| e.to_string())?;
    let builder = if a.smtp_port == 465 { SmtpTransport::relay(host) } else { SmtpTransport::starttls_relay(host) }
        .map_err(|e| e.to_string())?;
    let mut b = builder.port(a.smtp_port).timeout(Some(Duration::from_secs(20)));
    if let (Some(u), Some(p)) = (&a.smtp_user, &a.smtp_pass) {
        b = b.credentials(Credentials::new(u.clone(), p.clone()));
    }
    b.build().send(&msg).map(|_| ()).map_err(|e| e.to_string())
}

/// Sends to every configured channel; returns one result line per channel.
pub async fn notify(a: &AlertConfig, subject: &str, body: &str) -> Vec<String> {
    let mut jobs = Vec::new();
    if a.telegram_ready() {
        let a2 = a.clone();
        let text = format!("{subject}\n{body}");
        jobs.push((
            "Telegram",
            tokio::task::spawn_blocking(move || {
                send_telegram(
                    a2.telegram_token.as_deref().unwrap_or_default(),
                    a2.telegram_chat.as_deref().unwrap_or_default(),
                    &text,
                )
            }),
        ));
    }
    if a.mail_ready() {
        let a2 = a.clone();
        let (s, b) = (subject.to_string(), body.to_string());
        jobs.push(("Email", tokio::task::spawn_blocking(move || send_mail(&a2, &s, &b))));
    }
    let mut out = Vec::new();
    for (name, h) in jobs {
        out.push(match h.await {
            Ok(Ok(())) => format!("{name}: sent"),
            Ok(Err(e)) => format!("{name}: failed - {e}"),
            Err(e) => format!("{name}: failed - {e}"),
        });
    }
    out
}

async fn alert(st: &AppState, subject: &str, body: &str) {
    let a = current(st);
    if !a.telegram_ready() && !a.mail_ready() {
        return;
    }
    let res = notify(&a, subject, body).await;
    let line = format!("{subject} | {}", res.join("; "));
    tracing::info!("alert: {line}");
    db::audit(&st.db, "system", "alert", &line);
}

/* ---------------- threshold logic ---------------- */

#[derive(Default)]
struct Track {
    above: u32,
    alerting: bool,
    last: i64,
}

enum Ev {
    High,
    Recovered,
}

/// Fires after 2 checks in a row above the limit, repeats after the cooldown,
/// and announces recovery once the value is 5 points below the limit.
fn step(t: &mut Track, v: f64, thr: f64, now: i64, cooldown_s: i64) -> Option<Ev> {
    if v >= thr {
        t.above += 1;
        if t.above >= 2 && (!t.alerting || now - t.last >= cooldown_s) {
            t.alerting = true;
            t.last = now;
            return Some(Ev::High);
        }
    } else {
        t.above = 0;
        if t.alerting && v < thr - 5.0 {
            t.alerting = false;
            return Some(Ev::Recovered);
        }
    }
    None
}

/* ---------------- background watchers ---------------- */

pub async fn run(st: AppState) {
    tracing::info!("alerts: watching all servers; set up Telegram or email on the Alerts page");
    tokio::spawn(login_watch(st.clone()));
    metrics_watch(st).await;
}

async fn sample(st: &AppState, id: i64) -> Result<Value, AppError> {
    let s = servers::state_for(st, id)?;
    let cfg = s.cfg.clone();
    let fut = tokio::task::spawn_blocking(move || -> Result<Value, AppError> {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        let out = exec(&sess, status::CMD)?;
        Ok(status::parse(&out))
    });
    match tokio::time::timeout(Duration::from_secs(25), fut).await {
        Ok(r) => r.map_err(|e| AppError::Internal(e.to_string()))?,
        Err(_) => Err(AppError::Internal("timed out".into())),
    }
}

async fn metrics_watch(st: AppState) {
    let mut tracks: HashMap<(i64, &'static str), Track> = HashMap::new();
    let mut health: HashMap<i64, (u32, bool)> = HashMap::new(); // (failed checks, reported down)
    let mut last_run = 0i64;
    let mut tick = interval(Duration::from_secs(15));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let a = current(&st);
        if (!a.telegram_ready() && !a.mail_ready()) || now() - last_run < a.check_secs as i64 {
            continue;
        }
        last_run = now();
        let targets = servers::targets(&st);
        let results = join_all(targets.iter().map(|(id, _, _)| sample(&st, *id))).await;
        for ((id, name, _host), res) in targets.into_iter().zip(results) {
            let h = health.entry(id).or_insert((0, false));
            match res {
                Err(e) => {
                    h.0 += 1;
                    if h.0 >= 2 && !h.1 {
                        h.1 = true;
                        alert(&st, &format!("Server unreachable: {name}"), &format!("Could not reach {name} over SSH: {e}")).await;
                    }
                }
                Ok(v) => {
                    let was_down = h.1;
                    *h = (0, false);
                    if was_down {
                        alert(&st, &format!("Server back online: {name}"), &format!("{name} is reachable again.")).await;
                    }
                    for (metric, key, thr) in [("CPU", "cpu_percent", a.cpu), ("Memory", "mem_percent", a.mem), ("Disk", "disk_percent", a.disk)] {
                        let Some(val) = v[key].as_f64() else { continue };
                        let t = tracks.entry((id, metric)).or_default();
                        match step(t, val, thr, now(), a.cooldown_min * 60) {
                            Some(Ev::High) => {
                                alert(&st, &format!("High {metric} on {name}"), &format!("{metric} is at {val:.0}% (limit {thr:.0}%).")).await
                            }
                            Some(Ev::Recovered) => {
                                alert(&st, &format!("{metric} back to normal on {name}"), &format!("{metric} is now {val:.0}%.")).await
                            }
                            None => {}
                        }
                    }
                }
            }
        }
    }
}

async fn login_watch(st: AppState) {
    let mut last_id: i64 = {
        let c = db::lock(&st.db);
        c.query_row("SELECT COALESCE(MAX(id), 0) FROM audit_log", [], |r| r.get(0)).unwrap_or(0)
    };
    let (mut pending, mut last_alert, mut last_info) = (0i64, 0i64, String::new());
    let mut tick = interval(Duration::from_secs(15));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let a = current(&st);
        let rows: Vec<(i64, String, String, String)> = {
            let c = db::lock(&st.db);
            let mut out = Vec::new();
            if let Ok(mut stmt) = c.prepare(
                "SELECT id, username, action, detail FROM audit_log \
                 WHERE id > ?1 AND action IN ('login', 'login_failed', 'setup') ORDER BY id",
            ) {
                if let Ok(it) = stmt.query_map([last_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))) {
                    out = it.filter_map(|x| x.ok()).collect();
                }
            }
            out
        };
        for (id, user, action, detail) in rows {
            last_id = id;
            if action == "login_failed" {
                pending += 1;
                last_info = format!("user '{user}' from {detail}");
            } else if a.notify_login {
                alert(&st, "Panel login", &format!("{user} signed in from {detail}")).await;
            }
        }
        if pending >= a.failed_logins && now() - last_alert >= 600 {
            alert(&st, "Failed panel logins", &format!("{pending} failed login attempts. Latest: {last_info}.")).await;
            pending = 0;
            last_alert = now();
        }
    }
}

/* ---------------- API ---------------- */

pub async fn status_h(State(st): State<AppState>) -> Result<Json<Value>, AppError> {
    let a = current(&st);
    let recent = {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT ts, detail FROM audit_log WHERE action = 'alert' ORDER BY id DESC LIMIT 20")?;
        let it = stmt.query_map([], |r| Ok(json!({ "ts": r.get::<_, i64>(0)?, "detail": r.get::<_, String>(1)? })))?;
        let out = it.collect::<Result<Vec<_>, _>>()?;
        out
    };
    // secrets are never sent back to the browser, only whether they are set
    Ok(Json(json!({
        "telegram": a.telegram_ready(),
        "email": a.mail_ready(),
        "telegram_token_set": a.telegram_token.is_some(),
        "telegram_chat": a.telegram_chat.clone().unwrap_or_default(),
        "smtp_host": a.smtp_host.clone().unwrap_or_default(),
        "smtp_port": a.smtp_port,
        "smtp_user": a.smtp_user.clone().unwrap_or_default(),
        "smtp_pass_set": a.smtp_pass.is_some(),
        "mail_from": a.mail_from.clone().unwrap_or_default(),
        "mail_to": a.mail_to.clone().unwrap_or_default(),
        "cpu": a.cpu, "mem": a.mem, "disk": a.disk,
        "check_secs": a.check_secs, "cooldown_min": a.cooldown_min,
        "failed_logins": a.failed_logins, "notify_login": a.notify_login,
        "recent": recent,
    })))
}

#[derive(Deserialize)]
pub struct SaveReq {
    telegram_token: Option<String>,
    telegram_chat: Option<String>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    smtp_user: Option<String>,
    smtp_pass: Option<String>,
    mail_from: Option<String>,
    mail_to: Option<String>,
    check_secs: Option<u64>,
    cpu: Option<f64>,
    mem: Option<f64>,
    disk: Option<f64>,
    cooldown_min: Option<i64>,
    failed_logins: Option<i64>,
    notify_login: Option<bool>,
}

fn bad<T>(m: &str) -> Result<T, AppError> {
    Err(AppError::BadRequest(m.into()))
}

/// Trims a text field and checks its length. `None` means "not sent, keep as is".
fn text(v: Option<String>, max: usize, what: &str) -> Result<Option<String>, AppError> {
    match v {
        None => Ok(None),
        Some(s) => {
            let s = s.trim().to_string();
            if s.len() > max {
                return bad(&format!("{what} is too long"));
            }
            Ok(Some(s))
        }
    }
}

fn range<T: PartialOrd + Copy>(v: Option<T>, lo: T, hi: T, what: &str) -> Result<Option<T>, AppError> {
    match v {
        Some(x) if x < lo || x > hi => bad(&format!("{what} is out of range")),
        other => Ok(other),
    }
}

pub async fn save_h(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<SaveReq>,
) -> Result<Json<Value>, AppError> {
    let mut s = load_stored(&st);
    // secrets: not sent = keep, empty = remove, text = replace
    if let Some(v) = text(b.telegram_token, 200, "Telegram token")? {
        s.telegram_token = Some(v);
    }
    if let Some(v) = text(b.smtp_pass, 500, "SMTP password")? {
        s.smtp_pass = Some(v);
    }
    if let Some(v) = text(b.telegram_chat, 64, "Telegram chat ID")? {
        if !v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '@' | '_')) {
            return bad("Telegram chat ID may only contain digits, letters, - and @");
        }
        s.telegram_chat = Some(v);
    }
    if let Some(v) = text(b.smtp_host, 253, "SMTP host")? {
        if !v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')) {
            return bad("SMTP host must be a hostname like smtp.gmail.com");
        }
        s.smtp_host = Some(v);
    }
    if let Some(v) = text(b.smtp_user, 254, "SMTP username")? {
        s.smtp_user = Some(v);
    }
    for (field, dst, what) in [(b.mail_from, &mut s.mail_from, "From address"), (b.mail_to, &mut s.mail_to, "To address")] {
        if let Some(v) = text(field, 254, what)? {
            if !v.is_empty() && !v.contains('@') {
                return bad(&format!("{what} must be an email address"));
            }
            *dst = Some(v);
        }
    }
    if let Some(v) = range(b.smtp_port, 1, 65535, "SMTP port")? {
        s.smtp_port = Some(v);
    }
    if let Some(v) = range(b.check_secs, 15, 3600, "Check interval")? {
        s.check_secs = Some(v);
    }
    if let Some(v) = range(b.cpu, 1.0, 100.0, "CPU limit")? {
        s.cpu = Some(v);
    }
    if let Some(v) = range(b.mem, 1.0, 100.0, "Memory limit")? {
        s.mem = Some(v);
    }
    if let Some(v) = range(b.disk, 1.0, 100.0, "Disk limit")? {
        s.disk = Some(v);
    }
    if let Some(v) = range(b.cooldown_min, 1, 10080, "Repeat interval")? {
        s.cooldown_min = Some(v);
    }
    if let Some(v) = range(b.failed_logins, 1, 1000, "Failed login count")? {
        s.failed_logins = Some(v);
    }
    if let Some(v) = b.notify_login {
        s.notify_login = Some(v);
    }
    save_stored(&st, &s)?;
    db::audit(&st.db, &user.username, "alerts_config", "saved");
    Ok(Json(json!({ "ok": true })))
}

pub async fn test_h(State(st): State<AppState>, Extension(user): Extension<AuthUser>) -> Result<Json<Value>, AppError> {
    let a = current(&st);
    if !a.telegram_ready() && !a.mail_ready() {
        return bad("No alert channel is set up. Fill in Telegram or Email and press Save first.");
    }
    let res = notify(&a, "Test alert", "This is a test message from your KIN VPS panel.").await;
    db::audit(&st.db, &user.username, "alert_test", &res.join("; "));
    Ok(Json(json!({ "results": res })))
}
