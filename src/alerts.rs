use crate::{
    auth::{now, AuthUser},
    config::AlertConfig,
    db,
    error::AppError,
    servers::state_for,
    ssh::{connect, exec},
    status, AppState,
};
use axum::{extract::State, Extension, Json};
use futures_util::future::join_all;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::time::{interval, MissedTickBehavior};

impl AlertConfig {
    pub fn telegram_ready(&self) -> bool {
        self.telegram_token.is_some() && self.telegram_chat.is_some()
    }
    pub fn mail_ready(&self) -> bool {
        self.smtp_host.is_some() && self.mail_from.is_some() && self.mail_to.is_some()
    }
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
            let body = resp.into_string().unwrap_or_default().replace(token, "***");
            Err(format!("Telegram answered {code}: {body}"))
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
                .map_err(|_| "ALERT_MAIL_FROM is not a valid email address".to_string())?,
        )
        .to(
            a.mail_to.as_deref().unwrap_or_default().parse()
                .map_err(|_| "ALERT_MAIL_TO is not a valid email address".to_string())?,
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
pub async fn notify(st: &AppState, subject: &str, body: &str) -> Vec<String> {
    let mut jobs = Vec::new();
    if st.cfg.alerts.telegram_ready() {
        let cfg = st.cfg.clone();
        let text = format!("{subject}\n{body}");
        jobs.push((
            "Telegram",
            tokio::task::spawn_blocking(move || {
                send_telegram(
                    cfg.alerts.telegram_token.as_deref().unwrap_or_default(),
                    cfg.alerts.telegram_chat.as_deref().unwrap_or_default(),
                    &text,
                )
            }),
        ));
    }
    if st.cfg.alerts.mail_ready() {
        let cfg = st.cfg.clone();
        let (s, b) = (subject.to_string(), body.to_string());
        jobs.push(("Email", tokio::task::spawn_blocking(move || send_mail(&cfg.alerts, &s, &b))));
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
    let res = notify(st, subject, body).await;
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
    let a = &st.cfg.alerts;
    if !a.telegram_ready() && !a.mail_ready() {
        tracing::info!("alerts: off (set ALERT_TELEGRAM_* or ALERT_SMTP_* in .env to turn on)");
        return;
    }
    tracing::info!("alerts: on (telegram: {}, email: {})", a.telegram_ready(), a.mail_ready());
    tokio::spawn(login_watch(st.clone()));
    metrics_watch(st).await;
}

async fn sample(st: &AppState) -> Result<Value, AppError> {
    let cfg = st.cfg.clone();
    tokio::task::spawn_blocking(move || -> Result<Value, AppError> {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        let out = exec(&sess, status::CMD)?;
        Ok(status::parse(&out))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

#[derive(Default)]
struct Down {
    fails: u32,
    down: bool,
}

/// Every server in the panel is watched. A server that disappears from the UI
/// is dropped from the trackers automatically.
async fn metrics_watch(st: AppState) {
    let a = st.cfg.alerts.clone();
    let mut tracks: HashMap<(i64, &'static str), Track> = HashMap::new();
    let mut downs: HashMap<i64, Down> = HashMap::new();
    let mut tick = interval(Duration::from_secs(a.check_secs));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;

        let targets: Vec<(i64, String, String)> = {
            let c = db::lock(&st.db);
            let mut out = Vec::new();
            if let Ok(mut stmt) = c.prepare("SELECT id, name, host FROM servers ORDER BY id") {
                if let Ok(it) = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))) {
                    out = it.filter_map(|x| x.ok()).collect();
                }
            }
            out
        };
        if targets.is_empty() {
            continue;
        }
        let live: HashSet<i64> = targets.iter().map(|t| t.0).collect();
        tracks.retain(|(id, _), _| live.contains(id));
        downs.retain(|id, _| live.contains(id));

        let jobs = targets.into_iter().map(|(id, name, host)| {
            let st = st.clone();
            async move {
                let res = match state_for(&st, id) {
                    Ok(s) => sample(&s).await,
                    Err(e) => Err(e),
                };
                (id, name, host, res)
            }
        });
        for (id, name, host, res) in join_all(jobs).await {
            match res {
                Err(e) => {
                    let d = downs.entry(id).or_default();
                    d.fails += 1;
                    if d.fails >= 2 && !d.down {
                        d.down = true;
                        alert(
                            &st,
                            &format!("Server unreachable: {name}"),
                            &format!("Could not reach {name} ({host}) over SSH: {e}"),
                        )
                        .await;
                    }
                }
                Ok(v) => {
                    let d = downs.entry(id).or_default();
                    if d.down {
                        d.down = false;
                        alert(
                            &st,
                            &format!("Server back online: {name}"),
                            &format!("{name} ({host}) is reachable again."),
                        )
                        .await;
                    }
                    d.fails = 0;
                    let hostname = v["hostname"].as_str().unwrap_or(&name).to_string();
                    for (metric, key, thr) in [
                        ("CPU", "cpu_percent", a.cpu),
                        ("Memory", "mem_percent", a.mem),
                        ("Disk", "disk_percent", a.disk),
                    ] {
                        let Some(val) = v[key].as_f64() else { continue };
                        let t = tracks.entry((id, metric)).or_default();
                        match step(t, val, thr, now(), a.cooldown_min * 60) {
                            Some(Ev::High) => {
                                alert(
                                    &st,
                                    &format!("High {metric} on {hostname}"),
                                    &format!("{metric} is at {val:.0}% (limit {thr:.0}%)."),
                                )
                                .await
                            }
                            Some(Ev::Recovered) => {
                                alert(
                                    &st,
                                    &format!("{metric} back to normal on {hostname}"),
                                    &format!("{metric} is now {val:.0}%."),
                                )
                                .await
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
    let a = &st.cfg.alerts;
    let mut last_id: i64 = {
        let c = db::lock(&st.db);
        c.query_row("SELECT COALESCE(MAX(id), 0) FROM audit_log", [], |r| r.get(0)).unwrap_or(0)
    };
    let (mut pending, mut last_alert, mut last_info) = (0i64, 0i64, String::new());
    let mut tick = interval(Duration::from_secs(15));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let rows: Vec<(i64, String, String, String)> = {
            let c = db::lock(&st.db);
            let mut out = Vec::new();
            if let Ok(mut stmt) = c.prepare(
                "SELECT id, username, action, detail FROM audit_log \
                 WHERE id > ?1 AND action IN ('login', 'login_failed') ORDER BY id",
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
    let a = &st.cfg.alerts;
    let recent = {
        let c = db::lock(&st.db);
        let mut stmt = c.prepare("SELECT ts, detail FROM audit_log WHERE action = 'alert' ORDER BY id DESC LIMIT 20")?;
        let it = stmt.query_map([], |r| Ok(json!({ "ts": r.get::<_, i64>(0)?, "detail": r.get::<_, String>(1)? })))?;
        let out = it.collect::<Result<Vec<_>, _>>()?;
        out
    };
    Ok(Json(json!({
        "telegram": a.telegram_ready(),
        "email": a.mail_ready(),
        "cpu": a.cpu, "mem": a.mem, "disk": a.disk,
        "check_secs": a.check_secs, "cooldown_min": a.cooldown_min,
        "failed_logins": a.failed_logins, "notify_login": a.notify_login,
        "recent": recent,
    })))
}

pub async fn test_h(State(st): State<AppState>, Extension(user): Extension<AuthUser>) -> Result<Json<Value>, AppError> {
    if !st.cfg.alerts.telegram_ready() && !st.cfg.alerts.mail_ready() {
        return Err(AppError::BadRequest(
            "No alert channel is set up. Add ALERT_TELEGRAM_* or ALERT_SMTP_* to .env and restart the panel.".into(),
        ));
    }
    let res = notify(&st, "Test alert", "This is a test message from your KIN VPS panel.").await;
    db::audit(&st.db, &user.username, "alert_test", &res.join("; "));
    Ok(Json(json!({ "results": res })))
}

#[cfg(test)]
mod tests {
    use super::{step, Ev, Track};

    fn high(t: &mut Track, v: f64, at: i64) -> bool {
        matches!(step(t, v, 90.0, at, 1800), Some(Ev::High))
    }
    fn recovered(t: &mut Track, v: f64, at: i64) -> bool {
        matches!(step(t, v, 90.0, at, 1800), Some(Ev::Recovered))
    }

    #[test]
    fn thresholds_need_two_checks_and_respect_cooldown() {
        let mut t = Track::default();
        assert!(!high(&mut t, 95.0, 1_000));
        assert!(high(&mut t, 95.0, 1_060));
        assert!(!high(&mut t, 99.0, 1_120));
        assert!(high(&mut t, 99.0, 2_860));
        assert!(recovered(&mut t, 84.9, 3_000));
        assert!(!recovered(&mut t, 84.9, 3_100));
        assert!(!high(&mut t, 89.9, 3_200));
        assert!(!high(&mut t, 90.0, 3_260));
        assert!(high(&mut t, 90.0, 3_320));
    }
}
