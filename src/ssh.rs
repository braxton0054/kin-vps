use crate::{
    config::{VpsAuth, VpsConfig},
    error::AppError,
    AppState,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use ssh2::{HashType, MethodType, Session, Sftp};
use std::{
    io::Read,
    net::{TcpStream, ToSocketAddrs},
    path::Path,
    time::Duration,
};
use subtle::ConstantTimeEq;

/// Opens an authenticated, host-key-verified SSH session. Blocking: call from spawn_blocking.
pub fn connect(cfg: &VpsConfig, data_dir: &str) -> Result<Session, AppError> {
    let addr = (cfg.host.as_str(), cfg.port)
        .to_socket_addrs()
        .map_err(|e| AppError::Unreachable(format!("cannot resolve {}: {e}", cfg.host)))?
        .next()
        .ok_or_else(|| AppError::Unreachable(format!("no address for {}", cfg.host)))?;
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(cfg.connect_timeout_secs))
        .map_err(|e| AppError::Unreachable(format!("cannot reach {}:{} ({e})", cfg.host, cfg.port)))?;
    let _ = tcp.set_nodelay(true);

    let mut sess = Session::new().map_err(|e| AppError::Ssh(e.message().to_string()))?;
    sess.set_tcp_stream(tcp);
    sess.set_timeout(30_000);
    let _ = sess.method_pref(MethodType::HostKey, &cfg.host_key_algo);
    sess.handshake().map_err(|e| AppError::Ssh(format!("SSH handshake failed: {}", e.message())))?;

    verify_host_key(&sess, cfg, data_dir)?;

    match &cfg.auth {
        VpsAuth::Key { path, passphrase } => sess
            .userauth_pubkey_file(&cfg.user, None, Path::new(path), passphrase.as_deref())
            .map_err(|e| AppError::Ssh(format!("SSH key authentication failed: {}", e.message())))?,
        VpsAuth::KeyData { pem, passphrase } => {
            // libssh2's in-memory key auth is unavailable with the Windows crypto
            // backend, so there we use a short-lived private file instead.
            #[cfg(unix)]
            {
                sess.userauth_pubkey_memory(&cfg.user, None, pem, passphrase.as_deref())
                    .map_err(|e| AppError::Ssh(format!("SSH key authentication failed: {}", e.message())))?;
            }
            #[cfg(not(unix))]
            {
                let path = std::path::PathBuf::from(format!(
                    "{}/.kinvps_key_{}_{}.pem",
                    data_dir.trim_end_matches('/'),
                    std::process::id(),
                    rand::random::<u64>()
                ));
                std::fs::write(&path, pem)
                    .map_err(|e| AppError::Internal(format!("cannot stage SSH key: {e}")))?;
                if let Some(p) = path.to_str() {
                    crate::db::restrict(p, 0o600);
                }
                let res = sess.userauth_pubkey_file(&cfg.user, None, &path, passphrase.as_deref());
                let _ = std::fs::remove_file(&path);
                res.map_err(|e| {
                    AppError::Ssh(format!("SSH key authentication failed: {}", e.message()))
                })?;
            }
        }
        VpsAuth::Password(pw) => sess
            .userauth_password(&cfg.user, pw)
            .map_err(|e| AppError::Ssh(format!("SSH password authentication failed: {}", e.message())))?,
    }
    if !sess.authenticated() {
        return Err(AppError::Ssh("SSH authentication failed".into()));
    }
    sess.set_keepalive(true, 30);
    Ok(sess)
}

fn verify_host_key(sess: &Session, cfg: &VpsConfig, data_dir: &str) -> Result<(), AppError> {
    let hash = sess
        .host_key_hash(HashType::Sha256)
        .ok_or_else(|| AppError::Ssh("server did not present a host key".into()))?;
    let fp = STANDARD_NO_PAD.encode(hash);

    if let Some(pinned) = &cfg.host_key_sha256 {
        let p = pinned.trim().trim_start_matches("SHA256:").trim_end_matches('=');
        return if bool::from(p.as_bytes().ct_eq(fp.as_bytes())) {
            Ok(())
        } else {
            Err(AppError::Ssh("Host key mismatch - connection refused (possible man-in-the-middle)".into()))
        };
    }

    // trust-on-first-use, with one file per server
    let safe: String = format!("{}_{}", cfg.host, cfg.port)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-') { c } else { '_' })
        .collect();
    let file = format!("{}/host_key_{}.sha256", data_dir.trim_end_matches('/'), safe);
    match std::fs::read_to_string(&file) {
        Ok(saved) => {
            if bool::from(saved.trim().as_bytes().ct_eq(fp.as_bytes())) {
                Ok(())
            } else {
                Err(AppError::Ssh(
                    "Host key changed since first connection - refused. If the VPS was reinstalled, delete the matching host_key_*.sha256 file in the data dir.".into(),
                ))
            }
        }
        Err(_) => {
            std::fs::write(&file, &fp).map_err(|e| AppError::Internal(format!("cannot store host key: {e}")))?;
            crate::db::restrict(&file, 0o600);
            tracing::warn!("trusted host key on first use: SHA256:{fp}");
            Ok(())
        }
    }
}

/// Runs a command and returns stdout (lossy UTF-8).
pub fn exec(sess: &Session, cmd: &str) -> Result<String, AppError> {
    let mut ch = sess.channel_session()?;
    ch.exec(cmd)?;
    let mut buf = Vec::new();
    ch.read_to_end(&mut buf)?;
    let _ = ch.wait_close();
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Like `exec`, but merges stderr into the output and also returns the exit code.
pub fn exec_status(sess: &Session, cmd: &str) -> Result<(String, i32), AppError> {
    let mut ch = sess.channel_session()?;
    ch.handle_extended_data(ssh2::ExtendedData::Merge)?;
    ch.exec(cmd)?;
    let mut buf = Vec::new();
    ch.read_to_end(&mut buf)?;
    let _ = ch.wait_close();
    let code = ch.exit_status().unwrap_or(-1);
    Ok((String::from_utf8_lossy(&buf).into_owned(), code))
}

pub async fn with_sftp<T, F>(st: &AppState, f: F) -> Result<T, AppError>
where
    F: FnOnce(&Sftp) -> Result<T, AppError> + Send + 'static,
    T: Send + 'static,
{
    let cfg = st.cfg.clone();
    tokio::task::spawn_blocking(move || {
        let sess = connect(&cfg.vps, &cfg.data_dir)?;
        let sftp = sess.sftp()?;
        f(&sftp)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}
