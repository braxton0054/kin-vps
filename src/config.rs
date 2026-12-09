use std::net::SocketAddr;

#[derive(Clone)]
pub enum VpsAuth {
    Key { path: String, passphrase: Option<String> },
    KeyData { pem: String, passphrase: Option<String> },
    Password(String),
}

#[derive(Clone)]
pub struct VpsConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: VpsAuth,
    pub host_key_sha256: Option<String>,
    pub host_key_tofu: bool,
    pub host_key_algo: String,
    pub connect_timeout_secs: u64,
}

#[derive(Clone)]
pub struct AlertConfig {
    pub telegram_token: Option<String>,
    pub telegram_chat: Option<String>,
    pub smtp_host: Option<String>,
    pub smtp_port: u16,
    pub smtp_user: Option<String>,
    pub smtp_pass: Option<String>,
    pub mail_from: Option<String>,
    pub mail_to: Option<String>,
    pub check_secs: u64,
    pub cpu: f64,
    pub mem: f64,
    pub disk: f64,
    pub cooldown_min: i64,
    pub failed_logins: i64,
    pub notify_login: bool,
}

/// NOTE: deliberately does not derive Debug so secrets can never be logged by accident.
#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub data_dir: String,
    pub admin_user: String,
    pub admin_password: Option<String>,
    pub session_ttl_hours: i64,
    pub cookie_secure: bool,
    pub trust_proxy: bool,
    /// True when running as the desktop app (`--desktop`): first-run setup
    /// then needs no setup code, because only someone at this machine can
    /// reach the window (see setup.rs).
    pub desktop: bool,
    pub max_upload_mb: usize,
    pub max_terminals: usize,
    /// Template used to build a per-server connection. Host, user and auth are
    /// filled in from the database; only the tuning values come from .env.
    pub vps: VpsConfig,
    pub alerts: AlertConfig,
}

fn opt(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn flag(name: &str, default: bool) -> bool {
    match opt(name) {
        Some(v) => matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"),
        None => default,
    }
}

fn num<T: std::str::FromStr>(name: &str, default: T) -> Result<T, String> {
    match opt(name) {
        Some(v) => v.parse().map_err(|_| format!("invalid value for {name}")),
        None => Ok(default),
    }
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        let bind: SocketAddr = opt("KINVPS_BIND")
            .unwrap_or_else(|| "127.0.0.1:8080".into())
            .parse()
            .map_err(|_| "KINVPS_BIND must look like 127.0.0.1:8080".to_string())?;

        // Servers are configured in the web UI, never in .env. Keep only the
        // SSH tuning knobs here.
        Ok(Config {
            bind,
            data_dir: opt("KINVPS_DATA_DIR").unwrap_or_else(|| "./data".into()),
            admin_user: opt("KINVPS_ADMIN_USER").unwrap_or_else(|| "admin".into()),
            admin_password: opt("KINVPS_ADMIN_PASSWORD"),
            session_ttl_hours: num("KINVPS_SESSION_TTL_HOURS", 12i64)?.clamp(1, 24 * 30),
            cookie_secure: flag("KINVPS_COOKIE_SECURE", true),
            trust_proxy: flag("KINVPS_TRUST_PROXY", false),
            desktop: flag("KINVPS_DESKTOP", false),
            max_upload_mb: num("KINVPS_MAX_UPLOAD_MB", 512usize)?,
            max_terminals: num("KINVPS_MAX_TERMINALS", 5usize)?.max(1),
            vps: VpsConfig {
                host: String::new(),
                port: 22,
                user: String::new(),
                auth: VpsAuth::Password(String::new()),
                host_key_sha256: None,
                host_key_tofu: true,
                host_key_algo: opt("VPS_HOST_KEY_ALGO").unwrap_or_else(|| "ssh-ed25519".into()),
                connect_timeout_secs: num("VPS_CONNECT_TIMEOUT_SECS", 10u64)?,
            },
            alerts: AlertConfig {
                telegram_token: opt("ALERT_TELEGRAM_TOKEN"),
                telegram_chat: opt("ALERT_TELEGRAM_CHAT_ID"),
                smtp_host: opt("ALERT_SMTP_HOST"),
                smtp_port: num("ALERT_SMTP_PORT", 587u16)?,
                smtp_user: opt("ALERT_SMTP_USER"),
                smtp_pass: opt("ALERT_SMTP_PASS"),
                mail_from: opt("ALERT_MAIL_FROM"),
                mail_to: opt("ALERT_MAIL_TO"),
                check_secs: num("ALERT_CHECK_SECS", 60u64)?.max(15),
                cpu: num("ALERT_CPU", 90.0f64)?,
                mem: num("ALERT_MEM", 90.0f64)?,
                disk: num("ALERT_DISK", 90.0f64)?,
                cooldown_min: num("ALERT_COOLDOWN_MIN", 30i64)?.max(1),
                failed_logins: num("ALERT_FAILED_LOGINS", 3i64)?.max(1),
                notify_login: flag("ALERT_NOTIFY_LOGIN", true),
            },
        })
    }
}
