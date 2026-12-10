mod alerts;
mod archive;
mod audit;
mod auth;
#[cfg(any(target_os = "windows", target_os = "macos"))]
mod desktop;
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod desktop {
    /// Desktop mode needs a native webview; other platforms use a browser.
    pub fn run(_url: &str, _title: &str) -> ! {
        eprintln!(
            "kinvps: desktop mode is only available in the Windows and macOS builds - open the panel in your browser on this platform"
        );
        std::process::exit(1);
    }
}
mod manage;
mod media;
mod servers;
mod setup;
mod config;
mod db;
mod error;
mod files;
mod gui;
mod ssh;
mod status;
mod tailscale;
mod terminal;
mod tools;
mod web;

use config::Config;
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub db: db::Db,
    pub limiter: Arc<Mutex<HashMap<String, (u32, Instant)>>>,
    pub term_slots: Arc<Semaphore>,
    /// Live SSH tunnels to VPS-local web apps (see gui.rs).
    pub gui: gui::Tunnels,
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("kinvps: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("kinvps {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("kinvps=info")),
        )
        .init();

    // `--desktop`, `kinvps desktop` or KINVPS_DESKTOP=1 opens the panel in the
    // app's own window with the included browser instead of a browser tab.
    let desktop_mode = args.iter().skip(1).any(|a| a == "--desktop")
        || args.get(1).map(|s| s.as_str()) == Some("desktop")
        || std::env::var("KINVPS_DESKTOP")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false);

    let mut cfg = Config::from_env()?;
    // The included browser loads the panel over loopback HTTP, so a `Secure`
    // cookie would never be stored. Loopback is the trust boundary here.
    if desktop_mode {
        cfg.cookie_secure = false;
        cfg.desktop = true;
    }
    let cfg = Arc::new(cfg);
    let conn = db::open(&cfg)?;

    match args.get(1).map(|s| s.as_str()) {
        Some("passwd") => return auth::cli_user(&conn, args.get(2).ok_or("usage: kinvps passwd <username>")?, false),
        Some("adduser") => return auth::cli_user(&conn, args.get(2).ok_or("usage: kinvps adduser <username>")?, true),
        Some("desktop") | Some("--desktop") | None => {}
        Some(other) if other.starts_with('-') => {
            return Err(format!("unknown option '{other}' (use: --version, --desktop)"))
        }
        Some(other) => return Err(format!("unknown command '{other}' (use: passwd, adduser, desktop)")),
    }

    db::ensure_admin(&conn, &cfg)?;
    setup::prepare(&conn, &cfg)?;
    let db: db::Db = Arc::new(Mutex::new(conn));

    // hourly cleanup of expired sessions
    let db2 = db.clone();
    tokio::spawn(async move {
        let mut t = tokio::time::interval(Duration::from_secs(3600));
        loop {
            t.tick().await;
            {
                let c = db::lock(&db2);
                let _ = c.execute("DELETE FROM sessions WHERE expires_at < ?1", [auth::now()]);
            }
        }
    });

    let state = AppState {
        cfg: cfg.clone(),
        db,
        limiter: Arc::new(Mutex::new(HashMap::new())),
        term_slots: Arc::new(Semaphore::new(cfg.max_terminals)),
        gui: Arc::new(Mutex::new(HashMap::new())),
    };

    tokio::spawn(alerts::run(state.clone()));

    let app = web::router(state);
    // In desktop mode a port conflict usually means the web panel is already
    // running — reuse it instead of failing, so double-clicking the exe
    // while the service runs still opens a window.
    let listener = match tokio::net::TcpListener::bind(cfg.bind).await {
        Ok(l) => Some(l),
        Err(e) if desktop_mode && e.kind() == std::io::ErrorKind::AddrInUse => {
            tracing::info!(
                "port {} is already in use - opening the window against the running panel",
                cfg.bind
            );
            None
        }
        Err(e) => return Err(format!("cannot bind {}: {e}", cfg.bind)),
    };
    if listener.is_some() {
        tracing::info!("KINVPS listening on http://{}", cfg.bind);
    }

    if desktop_mode {
        // The window always talks to loopback, even when the panel also listens
        // on a public interface for remote access.
        let host = if cfg.bind.ip().is_unspecified() {
            format!("127.0.0.1:{}", cfg.bind.port())
        } else {
            cfg.bind.to_string()
        };
        let url = format!("http://{host}/");
        tracing::info!("opening the KINVPS window ({url})");

        if let Some(listener) = listener {
            tokio::spawn(async move {
                let served = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await;
                if let Err(e) = served {
                    tracing::error!("panel server stopped: {e}");
                }
            });
        }
        // Blocks the main thread until the window is closed; tao needs the
        // event loop on the main thread.
        desktop::run(&url, "KINVPS");
    } else {
        let listener = listener.expect("server mode binds above");
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(shutdown())
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(unix)]
async fn shutdown() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {},
        _ = term.recv() => {},
    }
    tracing::info!("shutting down");
}

#[cfg(not(unix))]
async fn shutdown() {
    let _ = tokio::signal::ctrl_c().await;
    tracing::info!("shutting down");
}
