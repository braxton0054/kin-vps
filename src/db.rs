use crate::{auth, config::Config};
use rusqlite::Connection;
use std::sync::{Arc, Mutex, MutexGuard};

/// chmod on Unix; no-op on Windows (use NTFS ACLs / a private folder there).
#[cfg(unix)]
pub fn restrict(path: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
}
#[cfg(not(unix))]
pub fn restrict(_path: &str, _mode: u32) {}

pub type Db = Arc<Mutex<Connection>>;

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_init.sql"),
    include_str!("../migrations/002_commands.sql"),
    include_str!("../migrations/003_servers.sql"),
    include_str!("../migrations/004_app_meta.sql"),
    include_str!("../migrations/005_settings.sql"),
];

pub fn lock(db: &Db) -> MutexGuard<'_, Connection> {
    db.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn open(cfg: &Config) -> Result<Connection, String> {
    std::fs::create_dir_all(&cfg.data_dir).map_err(|e| format!("cannot create data dir: {e}"))?;
    restrict(&cfg.data_dir, 0o700);
    let path = format!("{}/kinvps.db", cfg.data_dir.trim_end_matches('/'));
    let conn = Connection::open(&path).map_err(|e| format!("cannot open database: {e}"))?;
    restrict(&path, 0o600);
    conn.pragma_update(None, "journal_mode", "WAL").map_err(|e| e.to_string())?;
    conn.pragma_update(None, "foreign_keys", "ON").map_err(|e| e.to_string())?;
    migrate(&conn).map_err(|e| format!("migration failed: {e}"))?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let current: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate() {
        if (i as i64) >= current {
            conn.execute_batch(sql)?;
            conn.pragma_update(None, "user_version", (i + 1) as i64)?;
        }
    }
    Ok(())
}

pub fn ensure_admin(conn: &Connection, cfg: &Config) -> Result<(), String> {
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if n > 0 {
        return Ok(());
    }
    // With no password supplied the panel starts in first-run mode: the setup
    // screen in the browser creates the first admin with a one-time setup
    // code (see setup.rs). A generated/preset KINVPS_ADMIN_PASSWORD still
    // works for existing deployments.
    let Some(pw) = cfg.admin_password.as_deref() else {
        return Ok(());
    };
    if pw.len() < 12 {
        return Err("KINVPS_ADMIN_PASSWORD must be at least 12 characters".into());
    }
    let hash = auth::hash_password(pw).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO users (username, password_hash, created_at) VALUES (?1, ?2, ?3)",
        rusqlite::params![cfg.admin_user, hash, auth::now()],
    )
    .map_err(|e| e.to_string())?;
    tracing::info!("created initial admin user '{}'; remove KINVPS_ADMIN_PASSWORD from the environment now", cfg.admin_user);
    Ok(())
}

/// Records an action. Never pass secrets in `detail`.
pub fn audit(db: &Db, user: &str, action: &str, detail: &str) {
    let c = lock(db);
    let _ = c.execute(
        "INSERT INTO audit_log (ts, username, action, detail) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![auth::now(), user, action, detail],
    );
    tracing::info!(user, action, detail, "audit");
}
