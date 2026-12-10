use crate::{
    auth::AuthUser,
    db,
    error::AppError,
    files::{clean, PathQ},
    ssh::connect,
};
use axum::{
    body::Body,
    extract::Query,
    http::{header, HeaderMap, Response, StatusCode},
    Extension,
};
use std::{
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::ReceiverStream;

/// Only audio and video types are ever served inline (never html, svg or scripts).
fn mime_for(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "mp4" | "m4v" | "mov" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        _ => return None,
    })
}

/// (start, end_inclusive, is_partial). Err = range cannot be satisfied.
fn parse_range(h: Option<&str>, size: u64) -> Result<(u64, u64, bool), ()> {
    let full = (0, size.saturating_sub(1), false);
    let Some(spec) = h.and_then(|h| h.trim().strip_prefix("bytes=")) else {
        return Ok(full);
    };
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((a, b)) = first.split_once('-') else {
        return Ok(full);
    };
    if size == 0 {
        return Err(());
    }
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().map_err(|_| ())?; // "-500" = the last 500 bytes
        if n == 0 {
            return Err(());
        }
        (size.saturating_sub(n), size - 1)
    } else {
        let s: u64 = a.parse().map_err(|_| ())?;
        let e: u64 = if b.is_empty() { size - 1 } else { b.parse::<u64>().map_err(|_| ())?.min(size - 1) };
        (s, e)
    };
    if start > end || start >= size {
        return Err(());
    }
    Ok((start, end, true))
}

enum Meta {
    Play { size: u64, start: u64, len: u64, partial: bool },
    BadRange(u64),
}

/// Streams an audio/video file from the server with HTTP Range support,
/// so seeking and skipping work in the browser's player.
pub async fn stream_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    headers: HeaderMap,
    Query(qs): Query<PathQ>,
) -> Result<Response<Body>, AppError> {
    let path = clean(qs.path.as_deref().unwrap_or(""))?;
    let mime = mime_for(&path).ok_or_else(|| AppError::BadRequest("Not a supported audio or video file".into()))?;
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).map(|s| s.to_string());
    let cfg = st.cfg.clone();

    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
    let (meta_tx, meta_rx) = oneshot::channel::<Result<Meta, AppError>>();

    let stream_path = path.clone();
    tokio::task::spawn_blocking(move || {
        let setup = (|| -> Result<_, AppError> {
            let sess = connect(&cfg.vps, &cfg.data_dir)?;
            sess.set_timeout(30_000);
            let sftp = sess.sftp()?;
            let stat = sftp.stat(Path::new(&stream_path))?;
            if stat.is_dir() {
                return Err(AppError::BadRequest("That is a folder".into()));
            }
            let size = stat.size.unwrap_or(0);
            let mut file = sftp.open(Path::new(&stream_path))?;
            match parse_range(range.as_deref(), size) {
                Err(()) => Ok((sess, sftp, file, Meta::BadRange(size))),
                Ok((start, end, partial)) => {
                    let len = if size == 0 { 0 } else { end - start + 1 };
                    if len > 0 {
                        file.seek(SeekFrom::Start(start)).map_err(|e| AppError::Ssh(e.to_string()))?;
                    }
                    Ok((sess, sftp, file, Meta::Play { size, start, len, partial }))
                }
            }
        })();
        match setup {
            Err(e) => {
                let _ = meta_tx.send(Err(e));
            }
            Ok((_sess, _sftp, mut file, meta)) => {
                let len = match &meta {
                    Meta::Play { len, .. } => *len,
                    Meta::BadRange(_) => 0,
                };
                let _ = meta_tx.send(Ok(meta));
                let mut left = len;
                let mut buf = vec![0u8; 256 * 1024];
                while left > 0 {
                    let want = left.min(buf.len() as u64) as usize;
                    match file.read(&mut buf[..want]) {
                        Ok(0) => break,
                        Ok(n) => {
                            left -= n as u64;
                            // the browser closed the connection (seek/stop): quit quietly
                            if tx.blocking_send(Ok(buf[..n].to_vec())).is_err() {
                                return;
                            }
                        }
                        Err(e) => {
                            let _ = tx.blocking_send(Err(e));
                            return;
                        }
                    }
                }
            }
        }
    });

    let meta = meta_rx.await.map_err(|e| AppError::Internal(e.to_string()))??;
    db::audit(&st.db, &user.username, "stream_file", &path);
    let b = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CONTENT_DISPOSITION, "inline")
        .header(header::CACHE_CONTROL, "private, max-age=0");
    let res = match meta {
        Meta::BadRange(size) => b
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{size}"))
            .body(Body::empty()),
        Meta::Play { size, start, len, partial } => {
            let mut b = b.header(header::CONTENT_TYPE, mime).header(header::CONTENT_LENGTH, len);
            if partial {
                b = b
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_RANGE, format!("bytes {}-{}/{}", start, start + len - 1, size));
            }
            b.body(Body::from_stream(ReceiverStream::new(rx)))
        }
    };
    res.map_err(|e| AppError::Internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 1000), Ok((0, 999, false)));
        assert_eq!(parse_range(Some("bytes=0-99"), 1000), Ok((0, 99, true)));
        assert_eq!(parse_range(Some("bytes=500-"), 1000), Ok((500, 999, true)));
        assert_eq!(parse_range(Some("bytes=-100"), 1000), Ok((900, 999, true)));
        assert_eq!(parse_range(Some("bytes=-2000"), 1000), Ok((0, 999, true)));
        assert_eq!(parse_range(Some("bytes=0-9999"), 1000), Ok((0, 999, true)));
        assert_eq!(parse_range(Some("bytes=2000-"), 1000), Err(()));
        assert_eq!(parse_range(Some("bytes=90-10"), 1000), Err(()));
        assert_eq!(parse_range(Some("bytes=0-"), 0), Err(()));
        assert_eq!(parse_range(None, 0), Ok((0, 0, false)));
        assert_eq!(parse_range(Some("bytes=0-10,20-30"), 1000), Ok((0, 10, true)));
        assert_eq!(parse_range(Some("garbage"), 1000), Ok((0, 999, false)));
        assert_eq!(parse_range(Some("bytes=abc-def"), 1000), Err(()));
    }
}