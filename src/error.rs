use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use std::fmt;

#[derive(Debug)]
pub enum AppError {
    Unauthorized,
    BadLogin,
    Forbidden(String),
    BadRequest(String),
    NotFound(String),
    TooMany,
    /// TCP level failure: VPS considered offline
    Unreachable(String),
    /// SSH level failure (handshake, host key, auth, channel, sftp)
    Ssh(String),
    Internal(String),
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unauthorized => write!(f, "Authentication required"),
            Self::BadLogin => write!(f, "Invalid username or password"),
            Self::TooMany => write!(f, "Too many attempts, try again later"),
            Self::Forbidden(m)
            | Self::BadRequest(m)
            | Self::NotFound(m)
            | Self::Unreachable(m)
            | Self::Ssh(m)
            | Self::Internal(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for AppError {}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (code, msg) = match &self {
            Self::Unauthorized | Self::BadLogin => (StatusCode::UNAUTHORIZED, self.to_string()),
            Self::Forbidden(_) => (StatusCode::FORBIDDEN, self.to_string()),
            Self::BadRequest(_) => (StatusCode::BAD_REQUEST, self.to_string()),
            Self::NotFound(_) => (StatusCode::NOT_FOUND, self.to_string()),
            Self::TooMany => (StatusCode::TOO_MANY_REQUESTS, self.to_string()),
            Self::Unreachable(_) | Self::Ssh(_) => (StatusCode::BAD_GATEWAY, self.to_string()),
            Self::Internal(m) => {
                tracing::error!("internal error: {m}");
                (StatusCode::INTERNAL_SERVER_ERROR, "Internal server error".to_string())
            }
        };
        (code, Json(json!({ "error": msg }))).into_response()
    }
}

impl From<ssh2::Error> for AppError {
    fn from(e: ssh2::Error) -> Self {
        match e.code() {
            ssh2::ErrorCode::SFTP(2) => Self::NotFound("No such file or directory".into()),
            ssh2::ErrorCode::SFTP(3) => Self::Forbidden("Permission denied on the VPS".into()),
            _ => Self::Ssh(e.message().to_string()),
        }
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        Self::Ssh(e.to_string())
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Internal(e.to_string())
    }
}
