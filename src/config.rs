use std::net::SocketAddr;

pub enum VpsAuth {
    Key { path: String, passphrase: Option<String> },
    Password(String),
}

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

/// NOTE: deliberately does not derive Debug so secrets can never be logged by accident.
pub struct Config {
    pub bind: SocketAddr,
    pub data_dir: String,
    pub admin_user: String,
    pub admin_password: Option<String>,
    pub session_ttl_hours: i64,
    pub cookie_secure: bool,
    pub trust_proxy: bool,
    pub max_upload_mb: usize,
    pub max_terminals: usize,
    pub vps: VpsConfig,
}

fn opt(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn req(name: &str) -> Result<String, String> {
    opt(name).ok_or_else(|| format!("missing required environment variable {name}"))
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

        let auth = match req("VPS_AUTH")?.to_ascii_lowercase().as_str() {
            "key" => VpsAuth::Key {
                path: req("VPS_PRIVATE_KEY_PATH")?,
                passphrase: opt("VPS_KEY_PASSPHRASE"),
            },
            "password" => VpsAuth::Password(req("VPS_PASSWORD")?),
            _ => return Err("VPS_AUTH must be 'key' or 'password'".into()),
        };

        let host_key_sha256 = opt("VPS_HOST_KEY_SHA256");
        let host_key_tofu = flag("VPS_HOST_KEY_TOFU", false);
        if host_key_sha256.is_none() && !host_key_tofu {
            return Err("set VPS_HOST_KEY_SHA256 (recommended) or VPS_HOST_KEY_TOFU=true".into());
        }

        Ok(Config {
            bind,
            data_dir: opt("KINVPS_DATA_DIR").unwrap_or_else(|| "./data".into()),
            admin_user: opt("KINVPS_ADMIN_USER").unwrap_or_else(|| "admin".into()),
            admin_password: opt("KINVPS_ADMIN_PASSWORD"),
            session_ttl_hours: num("KINVPS_SESSION_TTL_HOURS", 12i64)?.clamp(1, 24 * 30),
            cookie_secure: flag("KINVPS_COOKIE_SECURE", true),
            trust_proxy: flag("KINVPS_TRUST_PROXY", false),
            max_upload_mb: num("KINVPS_MAX_UPLOAD_MB", 512usize)?,
            max_terminals: num("KINVPS_MAX_TERMINALS", 5usize)?.max(1),
            vps: VpsConfig {
                host: req("VPS_HOST")?,
                port: num("VPS_PORT", 22u16)?,
                user: req("VPS_USER")?,
                auth,
                host_key_sha256,
                host_key_tofu,
                host_key_algo: opt("VPS_HOST_KEY_ALGO").unwrap_or_else(|| "ssh-ed25519".into()),
                connect_timeout_secs: num("VPS_CONNECT_TIMEOUT_SECS", 10u64)?,
            },
        })
    }
}
