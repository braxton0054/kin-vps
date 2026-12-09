mod alerts;
mod archive;
mod audit;
mod auth;
mod manage;
mod servers;
mod config;
mod db;
mod error;
mod files;
mod ssh;
mod status;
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
}

#[tokio::main]
async fn main() {
    if let Err(e) = run().await {
        eprintln!("kinvps: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    if std::env::args().nth(1).map_or(false, |a| a == "--version" || a == "-V") {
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

    let cfg = Arc::new(Config::from_env()?);
    let conn = db::open(&cfg)?;

    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(|s| s.as_str()) {
        Some("passwd") => return auth::cli_user(&conn, args.get(2).ok_or("usage: kinvps passwd <username>")?, false),
        Some("adduser") => return auth::cli_user(&conn, args.get(2).ok_or("usage: kinvps adduser <username>")?, true),
        Some(other) => return Err(format!("unknown command '{other}' (use: passwd, adduser)")),
        None => {}
    }

    db::ensure_admin(&conn, &cfg)?;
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
    };

    tokio::spawn(alerts::run(state.clone()));

    let app = web::router(state);
    let listener = tokio::net::TcpListener::bind(cfg.bind)
        .await
        .map_err(|e| format!("cannot bind {}: {e}", cfg.bind))?;
    tracing::info!("KINVPS listening on http://{}", cfg.bind);

    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown())
        .await
        .map_err(|e| e.to_string())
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
