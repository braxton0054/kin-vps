use crate::{db, error::AppError, AppState};
use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub struct AuditQ {
    limit: Option<i64>,
    before: Option<i64>,
    q: Option<String>,
}

pub async fn list_h(
    State(st): State<AppState>,
    Query(q): Query<AuditQ>,
) -> Result<Json<Value>, AppError> {
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let before = q.before.unwrap_or(i64::MAX);
    let raw = q.q.unwrap_or_default();
    let needle = format!(
        "%{}%",
        raw.replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let dbh = st.db.clone();

    let entries = tokio::task::spawn_blocking(move || -> Result<Vec<Value>, AppError> {
        let c = db::lock(&dbh);
        let mut stmt = c.prepare(
            "SELECT id, ts, username, action, detail FROM audit_log \
            WHERE id < ?1 AND (username LIKE ?2 ESCAPE '\\' OR action LIKE ?2 ESCAPE '\\' OR detail LIKE ?2 ESCAPE '\\') \
            ORDER BY id DESC LIMIT ?3",
        )?;
        let rows = stmt.query_map(rusqlite::params![before, needle, limit], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "ts": r.get::<_, i64>(1)?,
                "username": r.get::<_, String>(2)?,
                "action": r.get::<_, String>(3)?,
                "detail": r.get::<_, String>(4)?,
            }))
        })?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row?);
        }
        Ok(entries)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))??;

    Ok(Json(json!({ "entries": entries })))
}
