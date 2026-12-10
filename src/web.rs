use crate::{alerts, archive, audit, auth, files, gui, manage, media, servers, setup, status, tailscale, terminal, tools, AppState};
use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue},
    middleware,
    response::{Html, IntoResponse},
    routing::{get, post, put},
    Router,
};
use tower_http::set_header::SetResponseHeaderLayer;

const CSP: &str = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; \
style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; img-src 'self' data:; \
connect-src 'self' https://cdn.jsdelivr.net ws: wss:; frame-src 'self' https: http:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async fn index() -> impl IntoResponse {
    ([(header::CACHE_CONTROL, "no-cache")], Html(include_str!("../static/index.html")))
}
async fn css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], include_str!("../static/app.css"))
}
async fn js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        include_str!("../static/app.js"),
    )
}
async fn desktop_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        include_str!("../static/desktop.css"),
    )
}
async fn cm_js() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        include_str!("../static/cm.js"),
    )
}
async fn cm_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")],
        include_str!("../static/cm.css"),
    )
}

pub fn router(st: AppState) -> Router {
    let upload_limit = st.cfg.max_upload_mb.saturating_mul(1024 * 1024);

    let protected = Router::new()
        .route("/me", get(auth::me))
        .route("/logout", post(auth::logout))
        .route("/status", get(status::handler))
        .route("/audit", get(audit::list_h))
        .route("/servers", get(servers::list_h).post(servers::create_h))
        .route("/servers/delete", post(servers::delete_h))
        .route("/servers/test", post(servers::test_h))
        .route("/servers/overview", get(servers::overview_h))
        .route("/alerts", get(alerts::status_h))
        .route("/alerts/test", post(alerts::test_h))
        .route("/alerts/config", post(alerts::save_h))
        .route("/account/password", post(setup::password_h))
        .route("/services", get(manage::services_h))
        .route("/services/action", post(manage::service_action_h))
        .route("/services/log", get(manage::service_log_h))
        .route("/processes", get(manage::processes_h))
        .route("/processes/kill", post(manage::kill_h))
        .route("/docker/containers", get(manage::docker_list_h))
        .route("/docker/action", post(manage::docker_action_h))
        .route("/docker/logs", get(manage::docker_logs_h))
        .route("/gui/services", get(gui::services_h))
        .route("/gui/open", post(gui::open_h))
        .route("/ts/status", get(tailscale::status_h))
        .route("/ts/install", post(tailscale::install_h))
        .route("/ts/login", post(tailscale::login_h))
        .route("/ts/update", post(tailscale::update_h))
        .route("/ts/down", post(tailscale::down_h))
        .route("/logs", get(tools::logs_h))
        .route("/commands", get(tools::cmds_list_h).post(tools::cmds_create_h))
        .route("/commands/delete", post(tools::cmds_delete_h))
        .route("/commands/run", post(tools::cmds_run_h))
        .route("/files", get(files::list_h))
        .route("/files/read", get(files::read_h))
        .route("/files/write", put(files::write_h))
        .route("/files/create", post(files::create_h))
        .route("/files/mkdir", post(files::mkdir_h))
        .route("/files/rename", post(files::rename_h))
        .route("/files/delete", post(files::delete_h))
        .route("/files/download", get(files::download_h))
        .route("/files/archive", get(archive::archive_h))
        .route("/files/stream", get(media::stream_h))
        .route("/files/upload", post(files::upload_h).layer(DefaultBodyLimit::max(upload_limit)))
        .layer(middleware::from_fn_with_state(st.clone(), auth::require_auth));

    Router::new()
        .route("/", get(index))
        .route("/app.css", get(css))
        .route("/desktop.css", get(desktop_css))
        .route("/app.js", get(js))
        .route("/cm.css", get(cm_css))
        .route("/cm.js", get(cm_js))
        .route("/api/login", post(auth::login))
        .route("/api/setup", get(setup::status_h).post(setup::setup_h))
        .nest("/api", protected)
        .route(
            "/ws/terminal",
            get(terminal::ws_handler).route_layer(middleware::from_fn_with_state(st.clone(), auth::require_auth)),
        )
        .layer(SetResponseHeaderLayer::overriding(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(SetResponseHeaderLayer::overriding(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY")))
        .layer(SetResponseHeaderLayer::overriding(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")))
        .layer(SetResponseHeaderLayer::overriding(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP)))
        .with_state(st)
}
