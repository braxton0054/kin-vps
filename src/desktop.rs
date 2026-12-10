//! Desktop mode: runs the panel and shows it in a native window backed by an
//! embedded browser engine (WebView2 on Windows, WKWebView on macOS).
//!
//! Two webviews live in the one window:
//! - the **panel** webview fills the window and shows the KINVPS panel;
//! - the **browser** webview is a child pane that the panel's Browser page
//!   shows, hides and navigates over IPC (`window.ipc.postMessage`).
//!
//! The browser pane is a real browser engine, so — unlike an `<iframe>`
//! preview — it can open any site, including ones that refuse to be framed.
//! Visited pages get no IPC handler, so untrusted sites cannot talk to the
//! host. The window talks to the local panel over loopback HTTP (see
//! `main.rs`). Server-only platforms (Linux) never compile this module.

use std::{cell::RefCell, rc::Rc};

use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use wry::{
    dpi::{PhysicalPosition, PhysicalSize},
    http::Request,
    PageLoadEvent, Rect, WebView, WebViewBuilder,
};

/// A webview shared between the IPC/page-load callbacks (all on the UI thread).
type Slot = Rc<RefCell<Option<Rc<WebView>>>>;

fn slot_new() -> Slot {
    Rc::new(RefCell::new(None))
}

fn slot_get(slot: &Slot) -> Option<Rc<WebView>> {
    slot.borrow().clone()
}

/// Only web pages may be loaded into the browser pane.
fn valid_url(url: &str) -> bool {
    url == "about:blank"
        || url.starts_with("http://")
        || url.starts_with("https://")
}

/// Tells the panel page about the browser pane: address, title, spinner and
/// back/forward availability, so its toolbar stays in sync.
fn push_state(panel: &Slot, browser: &Slot, loading: bool, title: Option<String>) {
    let Some(panel) = slot_get(panel) else { return };
    let (url, back, forward) = match slot_get(browser) {
        Some(b) => (
            b.url().unwrap_or_default(),
            b.can_go_back().unwrap_or(false),
            b.can_go_forward().unwrap_or(false),
        ),
        None => (String::new(), false, false),
    };
    let state = serde_json::json!({
        "url": url,
        "title": title.unwrap_or_default(),
        "loading": loading,
        "back": back,
        "forward": forward,
    });
    let script = format!(
        "window.__kvBrowser&&window.__kvBrowser.onState({state})"
    );
    let _ = panel.evaluate_script(&script);
}

fn physical_rect(v: &serde_json::Value) -> Option<Rect> {
    let num = |k: &str| v.get(k).and_then(|n| n.as_i64()).unwrap_or(0);
    let (x, y, w, h) = (num("x"), num("y"), num("w"), num("h"));
    if w <= 0 || h <= 0 {
        return None;
    }
    Some(Rect {
        position: wry::dpi::Position::Physical(PhysicalPosition::new(
            x.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
            y.clamp(i32::MIN as i64, i32::MAX as i64) as i32,
        )),
        size: wry::dpi::Size::Physical(PhysicalSize::new(
            w.clamp(0, u32::MAX as i64) as u32,
            h.clamp(0, u32::MAX as i64) as u32,
        )),
    })
}

/// Handles the panel page's browser commands:
///
/// `{"t":"show","x":..,"y":..,"w":..,"h":..,"url":".."}` — place the pane over
/// the panel's browser stage (physical pixels) and optionally navigate.
/// `{"t":"rect",...}` — re-place the pane (window resize / panel scroll).
/// `{"t":"hide"}`      — hide the pane and give focus back to the panel.
/// `{"t":"nav","url":".."}` / `{"t":"back"|"forward"|"reload"}` — navigate.
/// `{"t":"focus"}`     — give keyboard focus to the pane.
fn handle_ipc(body: &str, panel: &Slot, browser: &Slot, last_rect: &Rc<RefCell<Option<Rect>>>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return };
    let Some(t) = v.get("t").and_then(|x| x.as_str()) else { return };
    let Some(browser_view) = slot_get(browser) else { return };

    match t {
        "show" | "rect" => {
            if let Some(rect) = physical_rect(&v) {
                *last_rect.borrow_mut() = Some(rect);
                let _ = browser_view.set_bounds(rect);
            }
            let _ = browser_view.set_visible(true);
            if t == "show" {
                if let Some(url) = v.get("url").and_then(|x| x.as_str()) {
                    if valid_url(url) && browser_view.url().unwrap_or_default() != url {
                        let _ = browser_view.load_url(url);
                    }
                }
                let _ = browser_view.focus();
            }
        }
        "hide" => {
            *last_rect.borrow_mut() = None;
            let _ = browser_view.set_visible(false);
            if let Some(panel_view) = slot_get(panel) {
                let _ = panel_view.focus();
            }
        }
        "nav" => {
            if let Some(url) = v.get("url").and_then(|x| x.as_str()) {
                if valid_url(url) {
                    let _ = browser_view.load_url(url);
                    let _ = browser_view.focus();
                }
            }
        }
        "back" => {
            let _ = browser_view.go_back();
        }
        "forward" => {
            let _ = browser_view.go_forward();
        }
        "reload" => {
            let _ = browser_view.reload();
        }
        "focus" => {
            let _ = browser_view.focus();
        }
        _ => {}
    }
}

/// Disables GPU acceleration in the embedded engine. A black/blank window is
/// the classic symptom of WebView2 failing to paint with hardware
/// acceleration on some drivers; a management panel does not need the GPU.
/// (wry replaces its default browser arguments when custom ones are passed,
/// so its defaults are repeated here.)
#[cfg(windows)]
fn no_gpu(builder: WebViewBuilder) -> WebViewBuilder {
    use wry::WebViewBuilderExtWindows;
    builder.with_additional_browser_args(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --autoplay-policy=no-user-gesture-required --disable-gpu",
    )
}

#[cfg(not(windows))]
fn no_gpu(builder: WebViewBuilder) -> WebViewBuilder {
    builder
}

/// Opens the KINVPS window and blocks this thread until the window is closed.
///
/// `url` is the loopback address the panel is already listening on. This
/// function never returns: closing the window ends the process.
pub fn run(url: &str, title: &str) -> ! {
    let event_loop = EventLoop::new();

    // Fit the initial window inside the primary monitor so the Dock (pinned
    // to the bottom of the webview) is never off-screen on small displays.
    let (init_w, init_h) = event_loop
        .primary_monitor()
        .map(|m| {
            let s = m.scale_factor().max(0.5);
            let sz = m.size();
            (
                1280.0f64.min(sz.width as f64 / s),
                // reserve room for a bottom taskbar/dock so ours stays visible
                840.0f64.min((sz.height as f64 - 48.0).max(200.0) / s),
            )
        })
        .unwrap_or((1280.0, 840.0));

    let window = match WindowBuilder::new()
        .with_title(title)
        .with_inner_size(LogicalSize::new(init_w, init_h))
        .with_min_inner_size(LogicalSize::new(760.0, 520.0))
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(e) => {
            eprintln!("kinvps: cannot create window: {e}");
            std::process::exit(1);
        }
    };

    let panel_slot = slot_new();
    let browser_slot = slot_new();
    let last_rect: Rc<RefCell<Option<Rect>>> = Rc::new(RefCell::new(None));

    // --- the panel webview (fills the window, talks to the host over IPC) ---
    let ipc_panel = panel_slot.clone();
    let ipc_browser = browser_slot.clone();
    let ipc_rect = last_rect.clone();
    let panel = match no_gpu(WebViewBuilder::new())
        .with_url(url)
        .with_background_color((255, 255, 255, 255))
        .with_devtools(cfg!(debug_assertions))
        // The panel must never escape to an external browser window.
        .with_new_window_req_handler(|_url, _features| wry::NewWindowResponse::Deny)
        .with_initialization_script("window.__KV_DESKTOP__=true;")
        .with_ipc_handler(move |req: Request<String>| {
            handle_ipc(req.body(), &ipc_panel, &ipc_browser, &ipc_rect);
        })
        .build(&window)
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("kinvps: cannot start the included browser: {e}");
            std::process::exit(1);
        }
    };
    *panel_slot.borrow_mut() = Some(Rc::new(panel));

    // --- the browser pane (hidden until the Browser page shows it) ---
    let load_panel = panel_slot.clone();
    let load_browser = browser_slot.clone();
    let title_panel = panel_slot.clone();
    let title_browser = browser_slot.clone();
    let win_browser = browser_slot.clone();
    let browser = match no_gpu(WebViewBuilder::new())
        .with_url("about:blank")
        .with_background_color((255, 255, 255, 255))
        .with_visible(false)
        .with_devtools(cfg!(debug_assertions))
        .with_bounds(Rect::default())
        .with_navigation_handler(|u| valid_url(&u) || u.starts_with("data:"))
        .with_on_page_load_handler(move |event, _url| {
            let loading = matches!(event, PageLoadEvent::Started);
            push_state(&load_panel, &load_browser, loading, None);
        })
        .with_document_title_changed_handler(move |title| {
            push_state(&title_panel, &title_browser, false, Some(title));
        })
        .with_new_window_req_handler(move |url, _features| {
            // Links that ask for a new window stay in the embedded browser.
            if valid_url(&url) {
                if let Some(view) = slot_get(&win_browser) {
                    let _ = view.load_url(&url);
                }
            }
            wry::NewWindowResponse::Deny
        })
        .build_as_child(&window)
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("kinvps: cannot start the embedded browser pane: {e}");
            std::process::exit(1);
        }
    };
    let _ = browser.set_visible(false);
    *browser_slot.borrow_mut() = Some(Rc::new(browser));

    let resize_browser = browser_slot.clone();
    let resize_rect = last_rect.clone();

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => *control_flow = ControlFlow::Exit,
            // The panel page re-sends its stage rect on resize (it observes it
            // with a ResizeObserver); re-applying the last known rect covers
            // the native side of the same change.
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                if let (Some(rect), Some(view)) = (*resize_rect.borrow(), slot_get(&resize_browser)) {
                    let _ = view.set_bounds(rect);
                }
            }
            _ => {}
        }
    });
}
