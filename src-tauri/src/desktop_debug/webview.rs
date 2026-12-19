use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
use webview2_com::{
    CapturePreviewCompletedHandler, ExecuteScriptCompletedHandler,
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
};
use windows::Win32::{
    System::Com::{IStream, STREAM_SEEK_END, STREAM_SEEK_SET},
    UI::Shell::SHCreateMemStream,
};
use windows_core::w;

use super::Command;
use crate::shell::WINDOW_LABEL;

enum Snapshot {
    Png(Vec<u8>),
    State(String, f64),
}

fn read_stream(stream: &IStream) -> Option<Vec<u8>> {
    // The completion handler runs on the owning STA. Copy the stream here;
    // base64 encoding and pipe writes stay off the UI thread.
    unsafe {
        let mut len = 0;
        stream.Seek(0, STREAM_SEEK_END, Some(&mut len)).ok()?;
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let len = u32::try_from(len).ok()?;
        let mut bytes = vec![0; len as usize];
        let mut read = 0;
        if stream
            .Read(bytes.as_mut_ptr().cast(), len, Some(&mut read))
            .is_err()
        {
            return None;
        }
        (read == len).then_some(bytes)
    }
}

#[test]
fn memory_stream_returns_actual_png_dimensions_and_bytes() {
    let png = include_bytes!("../../icons/32x32.png");
    let stream = unsafe { SHCreateMemStream(Some(png)) }.unwrap();
    let response = png_response(&read_stream(&stream).unwrap()).unwrap();
    assert_eq!(response["width"], 32);
    assert_eq!(response["height"], 32);
    assert_eq!(response["base64"], STANDARD.encode(png));
    assert!(png_response(&png[..16]).is_err());
}

fn png_response(bytes: &[u8]) -> Result<Value, &'static str> {
    // IHDR reports actual preview pixels, independent of CSS size and DPI.
    if bytes.len() < 24 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        return Err("invalid preview");
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    Ok(json!({ "width": width, "height": height, "base64": STANDARD.encode(bytes) }))
}

pub(super) async fn request(app: &AppHandle, cmd: Command) -> Result<Value, &'static str> {
    const UNAVAILABLE: &str = "main WebView unavailable";
    let window = app.get_webview_window(WINDOW_LABEL).ok_or(UNAVAILABLE)?;
    let (tx, rx) = oneshot::channel();
    // A synchronous COM failure drops the handler (and sender). Never wait
    // for an asynchronous WebView2 callback on the UI thread.
    window
        .with_webview(move |platform| unsafe {
            if tx.is_closed() {
                return;
            }
            let controller = platform.controller();
            let Ok(webview) = controller.CoreWebView2() else {
                return;
            };
            match cmd {
                Command::Capture => {
                    let Some(stream) = SHCreateMemStream(None) else {
                        return;
                    };
                    let output = stream.clone();
                    let done = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                        status?;
                        if let Some(bytes) = read_stream(&output) {
                            let _ = tx.send(Snapshot::Png(bytes));
                        }
                        Ok(())
                    }));
                    let _ = webview.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        &stream,
                        &done,
                    );
                }
                Command::State => {
                    let mut zoom = 1.0;
                    if controller.ZoomFactor(&mut zoom).is_err() {
                        return;
                    }
                    let done =
                        ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                            status?;
                            let _ = tx.send(Snapshot::State(result, zoom));
                            Ok(())
                        }));
                    let _ = webview.ExecuteScript(w!("window.__piDebugState?.()"), &done);
                }
            }
        })
        .map_err(|_| UNAVAILABLE)?;

    match rx.await.map_err(|_| UNAVAILABLE)? {
        Snapshot::Png(bytes) => png_response(&bytes),
        Snapshot::State(raw, zoom) => {
            let ui: Value = serde_json::from_str(&raw).map_err(|_| UNAVAILABLE)?;
            if !ui.is_object() {
                return Err("UI state unavailable");
            }
            let size = window.inner_size().map_err(|_| UNAVAILABLE)?;
            Ok(json!({
                "ui": ui,
                "window": {
                    "width": size.width,
                    "height": size.height,
                    "scaleFactor": window.scale_factor().map_err(|_| UNAVAILABLE)?,
                    "zoomFactor": zoom,
                    "minimized": window.is_minimized().map_err(|_| UNAVAILABLE)?,
                    "visible": window.is_visible().map_err(|_| UNAVAILABLE)?,
                }
            }))
        }
    }
}
