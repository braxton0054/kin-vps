use crate::{audit, auth, files, status, terminal, AppState};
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
connect-src 'self' ws: wss:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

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

pub fn router(st: AppState) -> Router {
    let upload_limit = st.cfg.max_upload_mb.saturating_mul(1024 * 1024);

    let protected = Router::new()
        .route("/me", get(auth::me))
        .route("/logout", post(auth::logout))
        .route("/status", get(status::handler))
        .route("/audit", get(audit::list_h))
        .route("/files", get(files::list_h))
        .route("/files/read", get(files::read_h))
        .route("/files/write", put(files::write_h))
        .route("/files/create", post(files::create_h))
        .route("/files/mkdir", post(files::mkdir_h))
        .route("/files/rename", post(files::rename_h))
        .route("/files/delete", post(files::delete_h))
        .route("/files/download", get(files::download_h))
        .route("/files/upload", post(files::upload_h).layer(DefaultBodyLimit::max(upload_limit)))
        .layer(middleware::from_fn_with_state(st.clone(), auth::require_auth));

    Router::new()
        .route("/", get(index))
        .route("/app.css", get(css))
        .route("/app.js", get(js))
        .route("/api/login", post(auth::login))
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
