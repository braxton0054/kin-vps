use crate::{
    auth::AuthUser,
    db,
    error::AppError,
    ssh::{connect, with_sftp},
};
use axum::{
    body::Body,
    extract::{Multipart, Query},
    http::{header, Response},
    Extension, Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use ssh2::{OpenFlags, OpenType, Sftp};
use std::{io::{Read, Write}, path::Path};
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::ReceiverStream;

const MAX_EDIT_BYTES: u64 = 1024 * 1024;

/// Normalises an absolute remote path (resolves `.` and `..`, collapses `//`).
pub fn clean(p: &str) -> Result<String, AppError> {
    if p.is_empty() || p.len() > 4096 || p.contains('\0') {
        return Err(AppError::BadRequest("Invalid path".into()));
    }
    if !p.starts_with('/') {
        return Err(AppError::BadRequest("Path must be absolute".into()));
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    Ok(format!("/{}", parts.join("/")))
}

fn join(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn safe_name(n: &str) -> Option<String> {
    let base = n.rsplit(['/', '\\']).next().unwrap_or("");
    if base.is_empty() || base == "." || base == ".." || base.contains('\0') || base.len() > 255 {
        None
    } else {
        Some(base.to_string())
    }
}

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: String,
    is_dir: bool,
    is_symlink: bool,
    size: u64,
    mtime: u64,
    mode: String,
}

fn mode_string(perm: u32) -> String {
    format!("{:o}", perm & 0o7777)
}

fn list(sftp: &Sftp, path: &str) -> Result<Vec<Entry>, AppError> {
    let mut out = Vec::new();
    for (p, st) in sftp.readdir(Path::new(path))? {
        let name = match p.file_name() {
            Some(n) => n.to_string_lossy().into_owned(),
            None => continue,
        };
        let perm = st.perm.unwrap_or(0);
        let is_symlink = perm & 0o170000 == 0o120000;
        let is_dir = if is_symlink {
            sftp.stat(&p).map(|s| s.is_dir()).unwrap_or(false)
        } else {
            st.is_dir()
        };
        out.push(Entry {
            path: join(path, &name),
            name,
            is_dir,
            is_symlink,
            size: st.size.unwrap_or(0),
            mtime: st.mtime.unwrap_or(0),
            mode: mode_string(perm),
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

fn rm_rf(sftp: &Sftp, path: &Path, depth: u32) -> Result<(), AppError> {
    if depth > 64 {
        return Err(AppError::BadRequest("Directory nesting too deep".into()));
    }
    let st = sftp.lstat(path)?;
    if st.is_dir() {
        for (p, _) in sftp.readdir(path)? {
            rm_rf(sftp, &p, depth + 1)?;
        }
        sftp.rmdir(path)?;
    } else {
        sftp.unlink(path)?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct PathQ {
    pub path: Option<String>,
}

pub async fn list_h(crate::servers::Srv(st): crate::servers::Srv, Query(q): Query<PathQ>) -> Result<Json<Value>, AppError> {
    let v = with_sftp(&st, move |sftp| {
        let path = match q.path {
            Some(p) => clean(&p)?,
            None => sftp.realpath(Path::new("."))?.to_string_lossy().into_owned(),
        };
        let entries = list(sftp, &path)?;
        Ok(json!({ "path": path, "entries": entries }))
    })
    .await?;
    Ok(Json(v))
}

pub async fn read_h(crate::servers::Srv(st): crate::servers::Srv, Query(q): Query<PathQ>) -> Result<Json<Value>, AppError> {
    let path = clean(q.path.as_deref().unwrap_or(""))?;
    let v = with_sftp(&st, move |sftp| {
        let stat = sftp.stat(Path::new(&path))?;
        if stat.is_dir() {
            return Err(AppError::BadRequest("That is a directory".into()));
        }
        if stat.size.unwrap_or(0) > MAX_EDIT_BYTES {
            return Err(AppError::BadRequest("File is larger than 1 MB; download it instead".into()));
        }
        let mut f = sftp.open(Path::new(&path))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        let content = String::from_utf8(buf).map_err(|_| AppError::BadRequest("Binary file cannot be edited as text".into()))?;
        Ok(json!({ "path": path, "content": content }))
    })
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct WriteReq {
    path: String,
    content: String,
}

pub async fn write_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<WriteReq>,
) -> Result<Json<Value>, AppError> {
    let path = clean(&b.path)?;
    if b.content.len() as u64 > MAX_EDIT_BYTES {
        return Err(AppError::BadRequest("Content larger than 1 MB".into()));
    }
    let p2 = path.clone();
    with_sftp(&st, move |sftp| {
        let mut f = sftp.create(Path::new(&p2))?;
        f.write_all(b.content.as_bytes())?;
        Ok(())
    })
    .await?;
    db::audit(&st.db, &user.username, "file_write", &path);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct OnePath {
    path: String,
}

pub async fn create_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<OnePath>,
) -> Result<Json<Value>, AppError> {
    let path = clean(&b.path)?;
    let p2 = path.clone();
    with_sftp(&st, move |sftp| {
        sftp.open_mode(Path::new(&p2), OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE, 0o644, OpenType::File)?;
        Ok(())
    })
    .await?;
    db::audit(&st.db, &user.username, "file_create", &path);
    Ok(Json(json!({ "ok": true })))
}

pub async fn mkdir_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<OnePath>,
) -> Result<Json<Value>, AppError> {
    let path = clean(&b.path)?;
    let p2 = path.clone();
    with_sftp(&st, move |sftp| {
        sftp.mkdir(Path::new(&p2), 0o755)?;
        Ok(())
    })
    .await?;
    db::audit(&st.db, &user.username, "mkdir", &path);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct RenameReq {
    from: String,
    to: String,
}

pub async fn rename_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<RenameReq>,
) -> Result<Json<Value>, AppError> {
    let from = clean(&b.from)?;
    let to = clean(&b.to)?;
    if from == "/" || to == "/" {
        return Err(AppError::BadRequest("Refusing to rename /".into()));
    }
    let (f2, t2) = (from.clone(), to.clone());
    with_sftp(&st, move |sftp| {
        sftp.rename(Path::new(&f2), Path::new(&t2), None)?;
        Ok(())
    })
    .await?;
    db::audit(&st.db, &user.username, "rename", &format!("{from} -> {to}"));
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Json(b): Json<OnePath>,
) -> Result<Json<Value>, AppError> {
    let path = clean(&b.path)?;
    if path == "/" {
        return Err(AppError::BadRequest("Refusing to delete /".into()));
    }
    let p2 = path.clone();
    with_sftp(&st, move |sftp| rm_rf(sftp, Path::new(&p2), 0)).await?;
    db::audit(&st.db, &user.username, "delete", &path);
    Ok(Json(json!({ "ok": true })))
}

pub async fn download_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Query(q): Query<PathQ>,
) -> Result<Response<Body>, AppError> {
    let path = clean(q.path.as_deref().unwrap_or(""))?;
    let filename: String = path
        .rsplit('/')
        .next()
        .unwrap_or("download")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();

    let (tx, rx) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(8);
    let (meta_tx, meta_rx) = oneshot::channel::<Result<u64, AppError>>();
    let cfg = st.cfg.clone();
    let p2 = path.clone();

    tokio::task::spawn_blocking(move || {
        let setup = (|| -> Result<_, AppError> {
            let sess = connect(&cfg.vps, &cfg.data_dir)?;
            let sftp = sess.sftp()?;
            let stat = sftp.stat(Path::new(&p2))?;
            if stat.is_dir() {
                return Err(AppError::BadRequest("Cannot download a directory".into()));
            }
            let f = sftp.open(Path::new(&p2))?;
            Ok((sess, sftp, f, stat.size.unwrap_or(0)))
        })();
        match setup {
            Err(e) => {
                let _ = meta_tx.send(Err(e));
            }
            Ok((_sess, _sftp, mut f, size)) => {
                let _ = meta_tx.send(Ok(size));
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match f.read(&mut buf) {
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
            }
        }
    });

    let size = meta_rx
        .await
        .map_err(|e| AppError::Internal(e.to_string()))??;
    db::audit(&st.db, &user.username, "download", &path);

    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_LENGTH, size)
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\""))
        .header("X-Content-Type-Options", "nosniff")
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .map_err(|e| AppError::Internal(e.to_string()))
}

pub async fn upload_h(
    crate::servers::Srv(st): crate::servers::Srv,
    Extension(user): Extension<AuthUser>,
    Query(q): Query<PathQ>,
    mut mp: Multipart,
) -> Result<Json<Value>, AppError> {
    let dir = clean(q.path.as_deref().unwrap_or(""))?;
    let mut uploaded: Vec<String> = Vec::new();

    while let Some(mut field) = mp.next_field().await.map_err(|e| AppError::BadRequest(e.to_string()))? {
        let Some(fname) = field.file_name().map(|s| s.to_string()) else { continue };
        let name = safe_name(&fname).ok_or_else(|| AppError::BadRequest("Invalid file name".into()))?;
        let dest = join(&dir, &name);

        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(8);
        let cfg = st.cfg.clone();
        let d2 = dest.clone();
        let writer = tokio::task::spawn_blocking(move || -> Result<(), AppError> {
            let sess = connect(&cfg.vps, &cfg.data_dir)?;
            let sftp = sess.sftp()?;
            let mut f = sftp.open_mode(
                Path::new(&d2),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUSIVE,
                0o644,
                OpenType::File,
            )?;
            while let Some(chunk) = rx.blocking_recv() {
                f.write_all(&chunk)?;
            }
            Ok(())
        });

        let mut read_err: Option<AppError> = None;
        loop {
            match field.chunk().await {
                Ok(Some(c)) => {
                    if tx.send(c.to_vec()).await.is_err() {
                        break; // writer died; its error is reported below
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    read_err = Some(AppError::BadRequest(e.to_string()));
                    break;
                }
            }
        }
        drop(tx);
        writer.await.map_err(|e| AppError::Internal(e.to_string()))??;
        if let Some(e) = read_err {
            return Err(e);
        }
        db::audit(&st.db, &user.username, "upload", &dest);
        uploaded.push(name);
    }
    Ok(Json(json!({ "ok": true, "uploaded": uploaded })))
}
