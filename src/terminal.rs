use crate::{auth::AuthUser, config::Config, db, error::AppError, ssh::connect, AppState};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::{IntoResponse, Response},
    Extension,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use ssh2::Channel;
use std::{
    io::{ErrorKind, Read, Write},
    sync::{
        mpsc::{Receiver, TryRecvError},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{mpsc, OwnedSemaphorePermit};

enum Input {
    Data(Vec<u8>),
    Resize(u32, u32),
}

enum Out {
    Data(Vec<u8>),
    Status(String),
    Error(String),
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum ClientMsg {
    #[serde(rename = "i")]
    Input { d: String },
    #[serde(rename = "r")]
    Resize { c: u32, r: u32 },
}

pub async fn ws_handler(
    State(st): State<AppState>,
    Extension(user): Extension<AuthUser>,
    ws: WebSocketUpgrade,
) -> Response {
    let permit = match st.term_slots.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => return AppError::BadRequest("Too many open terminals".into()).into_response(),
    };
    ws.max_message_size(1 << 20)
        .on_upgrade(move |socket| run(st, socket, permit, user))
}

async fn run(st: AppState, socket: WebSocket, _permit: OwnedSemaphorePermit, user: AuthUser) {
    db::audit(&st.db, &user.username, "terminal_open", "");
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<Out>(64);
    let (in_tx, in_rx) = std::sync::mpsc::channel::<Input>();

    let cfg = st.cfg.clone();
    tokio::task::spawn_blocking(move || shell_thread(cfg, in_rx, out_tx));

    loop {
        tokio::select! {
            msg = ws_rx.next() => match msg {
                Some(Ok(Message::Text(t))) => match serde_json::from_str::<ClientMsg>(&t) {
                    Ok(ClientMsg::Input { d }) => { let _ = in_tx.send(Input::Data(d.into_bytes())); }
                    Ok(ClientMsg::Resize { c, r }) => { let _ = in_tx.send(Input::Resize(c.clamp(1, 500), r.clamp(1, 200))); }
                    Err(_) => {}
                },
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                _ => {}
            },
            out = out_rx.recv() => match out {
                Some(Out::Data(b)) => { if ws_tx.send(Message::Binary(b)).await.is_err() { break; } }
                Some(Out::Status(m)) => { let _ = ws_tx.send(Message::Text(json!({"t":"status","m":m}).to_string())).await; }
                Some(Out::Error(m)) => { let _ = ws_tx.send(Message::Text(json!({"t":"error","m":m}).to_string())).await; }
                None => { let _ = ws_tx.send(Message::Text(json!({"t":"exit"}).to_string())).await; break; }
            }
        }
    }
    drop(in_tx); // tells the shell thread to close the channel
    let _ = ws_tx.close().await;
    db::audit(&st.db, &user.username, "terminal_close", "");
}

fn write_all_nb(ch: &mut Channel, mut d: &[u8]) -> Result<(), AppError> {
    let mut tries = 0u32;
    while !d.is_empty() {
        match ch.write(d) {
            Ok(n) => d = &d[n..],
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                tries += 1;
                if tries > 3000 {
                    return Err(AppError::Ssh("terminal write timed out".into()));
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn shell_thread(cfg: Arc<Config>, rx: Receiver<Input>, tx: mpsc::Sender<Out>) {
    if let Err(e) = run_shell(&cfg, &rx, &tx) {
        let _ = tx.blocking_send(Out::Error(e.to_string()));
    }
}

fn run_shell(cfg: &Config, rx: &Receiver<Input>, tx: &mpsc::Sender<Out>) -> Result<(), AppError> {
    let sess = connect(&cfg.vps, &cfg.data_dir)?;
    let mut ch = sess.channel_session()?;
    ch.request_pty("xterm-256color", None, Some((80, 24, 0, 0)))?;
    ch.shell()?;
    let _ = tx.blocking_send(Out::Status("connected".into()));
    sess.set_blocking(false);

    let mut buf = [0u8; 16 * 1024];
    loop {
        loop {
            match rx.try_recv() {
                Ok(Input::Data(d)) => write_all_nb(&mut ch, &d)?,
                Ok(Input::Resize(c, r)) => {
                    sess.set_blocking(true);
                    let _ = ch.request_pty_size(c, r, None, None);
                    sess.set_blocking(false);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    sess.set_blocking(true);
                    let _ = ch.close();
                    return Ok(());
                }
            }
        }
        match ch.read(&mut buf) {
            Ok(0) => {
                if ch.eof() {
                    break;
                }
            }
            Ok(n) => {
                if tx.blocking_send(Out::Data(buf[..n].to_vec())).is_err() {
                    return Ok(());
                }
                continue;
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {}
            Err(e) => return Err(e.into()),
        }
        if ch.eof() {
            break;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    Ok(())
}
