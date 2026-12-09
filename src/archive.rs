use crate::{
    auth::AuthUser,
    db,
    error::AppError,
    files::{clean, PathQ},
    ssh::{connect, exec_status},
};
use axum::{
    body::Body,
    extract::{Extension, Query},
    http::header,
    response::Response,
};
use std::io::Read;
use std::path::Path;
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::ReceiverStream;

/// Quotes a value for safe use as a single POSIX shell word.
fn shq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Streams a folder to the browser as a `.zip` when the VPS has the `zip`
/// utility, otherwise as a `.tar.gz`. Nothing is written to remote disk:
/// both archivers write the archive to stdout.
pub async fn archive_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Query(q): Query<PathQ>,
) -> Result<Response<Body>, AppError> {
    let path = clean(q.path.as_deref().unwrap_or(""))?;
    if path == "/" {
        return Err(AppError::BadRequest("Refusing to archive the filesystem root".into()));
    }
    let name = path.rsplit('/').next().unwrap_or("archive");
    if name.is_empty() {
        return Err(AppError::BadRequest("Invalid folder".into()));
    }
    let parent = match path.rfind('/') {
        Some(0) => "/",
        Some(i) => &path[..i],
        None => "/",
    };

    let base: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();
    let base = if base.is_empty() { "archive".to_string() } else { base };

    let probe = "command -v zip >/dev/null 2>&1 && printf zip || printf tar".to_string();
    let zip_cmd = format!("cd {} && zip -r -q -y - {}", shq(parent), shq(name));
    let tar_cmd = format!("tar czf - -C {} {}", shq(parent), shq(name));

    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(8);
    let (meta_tx, meta_rx) = oneshot::channel::<Result<&'static str, AppError>>();
    let cfg = st.cfg.clone();
    let audit_path = path.clone();

    tokio::task::spawn_blocking(move || {
        let setup = (|| -> Result<_, AppError> {
            let sess = connect(&cfg.vps, &cfg.data_dir)?;
            // Large folders can take a while to gather; fail instead of hanging forever.
            sess.set_timeout(120_000);
            let sftp = sess.sftp()?;
            let stat = sftp.stat(Path::new(&audit_path))?;
            if !stat.is_dir() {
                return Err(AppError::BadRequest("Only folders can be archived".into()));
            }
            drop(sftp);
            let (out, code) = exec_status(&sess, &probe)?;
            if code != 0 {
                return Err(AppError::Ssh("cannot inspect remote archive tools".into()));
            }
            let kind = if out.trim() == "zip" { "zip" } else { "tar.gz" };
            let mut ch = sess.channel_session()?;
            ch.exec(if kind == "zip" { &zip_cmd } else { &tar_cmd })?;
            Ok((sess, ch, kind))
        })();

        match setup {
            Err(e) => {
                let _ = meta_tx.send(Err(e));
            }
            Ok((_sess, mut ch, kind)) => {
                let _ = meta_tx.send(Ok(kind));
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match ch.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if tx.blocking_send(Ok(buf[..n].to_vec())).is_err() {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = tx.blocking_send(Err(e));
                            break;
                        }
                    }
                }
                let _ = ch.wait_close();
                let code = ch.exit_status().unwrap_or(-1);
                // zip: 1 = some files changed/unreadable, 18 = could not read a file.
                // tar: 1 = files changed while being read. The stream is usable in all cases.
                let ok = code == 0 || code == 1 || (kind == "zip" && code == 18);
                if !ok {
                    tracing::warn!(code, folder = %audit_path, "folder archive command failed");
                }
            }
        }
    });

    let kind = meta_rx
        .await
        .map_err(|e| AppError::Internal(e.to_string()))??;
    db::audit(&st.db, &user.username, "download_folder", &path);

    let filename = format!("{base}.{kind}");
    Response::builder()
        .header(
            header::CONTENT_TYPE,
            if kind == "zip" { "application/zip" } else { "application/gzip" },
        )
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\""))
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .map_err(|e| AppError::Internal(e.to_string()))
}
