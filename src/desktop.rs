//! Desktop mode: runs the panel and shows it in a native window backed by an
//! embedded browser (WebView2 on Windows, WKWebView on macOS).
//!
//! This is the "included browser" that ships with the desktop build: there is
//! no need to install or open anything else, the panel is a normal app window.
//! The window talks to the local panel over loopback HTTP (see `main.rs`).
//!
//! Server-only platforms (Linux) never compile this module.

use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use wry::WebViewBuilder;

/// Opens the KINVPS window and blocks this thread until the window is closed.
///
/// `url` is the loopback address the panel is already listening on. This
/// function never returns: closing the window ends the process.
pub fn run(url: &str, title: &str) -> ! {
    let event_loop = EventLoop::new();

    let window = match WindowBuilder::new()
        .with_title(title)
        .with_inner_size(LogicalSize::new(1280.0, 840.0))
        .with_min_inner_size(LogicalSize::new(760.0, 520.0))
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(e) => {
            eprintln!("kinvps: cannot create window: {e}");
            std::process::exit(1);
        }
    };

    // Keep the view alive for as long as the event loop runs.
    let _webview = match WebViewBuilder::new()
        .with_url(url)
        .with_devtools(cfg!(debug_assertions))
        .build(&window)
    {
        Ok(v) => v,
        Err(e) => {
            eprintln!("kinvps: cannot start the included browser: {e}");
            std::process::exit(1);
        }
    };

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}
