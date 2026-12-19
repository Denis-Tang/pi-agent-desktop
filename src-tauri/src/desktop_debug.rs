//! The only WebView IPC command is the preference. Debug requests arrive
//! exclusively over the local, user-scoped Windows pipe.
#[cfg(windows)]
mod pipe;
#[cfg(windows)]
mod webview;

#[cfg(windows)]
use crate::native_prefs::{read_ui_prefs, write_ui_prefs};
#[cfg(windows)]
use std::sync::Mutex;
use tauri::AppHandle;

#[cfg(windows)]
static SERVER: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);

#[cfg(windows)]
const DEV: bool = !cfg!(feature = "custom-protocol");
#[cfg(windows)]
const KEY: &str = if DEV {
    "desktopDebugDev"
} else {
    "desktopDebug"
};

#[cfg(windows)]
pub fn initialize(app: &AppHandle) {
    if read_ui_prefs(app)[KEY].as_bool().unwrap_or(DEV) {
        match pipe::bind() {
            Ok(listener) => *SERVER.lock().unwrap() = Some(pipe::serve(app.clone(), listener)),
            Err(_) => crate::logging::desktop_log(app, "desktop debug pipe unavailable"),
        }
    }
}

#[tauri::command]
pub fn desktop_debug_enabled(app: AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    #[cfg(not(windows))]
    {
        let _ = (app, enabled);
        Err("unsupported".into())
    }
    #[cfg(windows)]
    {
        let mut server = SERVER.lock().unwrap();
        let running = server
            .as_ref()
            .is_some_and(|task| !task.inner().is_finished());
        let Some(enabled) = enabled else {
            return Ok(running);
        };
        // Bind before saving consent. On a failed write the new listener must
        // never serve a request. Disabling always stops pending work too.
        let listener = if enabled && !running {
            Some(pipe::bind()?)
        } else {
            None
        };
        if !enabled {
            if let Some(task) = server.take() {
                task.abort();
            }
        }
        let mut prefs = read_ui_prefs(&app);
        prefs[KEY] = enabled.into();
        write_ui_prefs(&app, &prefs)?;
        if let Some(listener) = listener {
            *server = Some(pipe::serve(app, listener));
        }
        Ok(enabled)
    }
}

#[cfg(any(windows, test))]
const MAX_LINE: usize = 128;

#[cfg(any(windows, test))]
#[derive(Debug, PartialEq)]
enum Command {
    Capture,
    State,
}

#[cfg(any(windows, test))]
fn parse(line: &[u8], enabled: bool) -> Result<Command, &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        cmd: String,
    }
    if !enabled {
        return Err("disabled");
    }
    if line.len() > MAX_LINE || !line.ends_with(b"\n") || !line.trim_ascii_start().starts_with(b"{")
    {
        return Err("invalid request");
    }
    let request: Request = serde_json::from_slice(line).map_err(|_| "invalid request")?;
    match request.cmd.as_str() {
        "capture" => Ok(Command::Capture),
        "state" => Ok(Command::State),
        _ => Err("invalid request"),
    }
}

#[cfg(any(windows, test))]
fn sddl(sid: &str) -> String {
    format!("D:P(A;;GA;;;{sid})")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_two_exact_requests() {
        assert_eq!(
            parse(b"{\"cmd\":\"capture\"}\n", true),
            Ok(Command::Capture)
        );
        assert_eq!(parse(b"{\"cmd\":\"state\"}\r\n", true), Ok(Command::State));
        for bad in [
            r#"{"cmd":"capture","path":"out.png"}"#,
            r#"{"cmd":"state","script":"x"}"#,
            r#"{"cmd":"eval"}"#,
            r#"{"cmd":"capture","cmd":"state"}"#,
            r#"["state"]"#,
            r#"{}"#,
        ] {
            assert!(parse(format!("{bad}\n").as_bytes(), true).is_err());
        }
        let long = format!("{{\"cmd\":\"state\"}}{}\n", " ".repeat(MAX_LINE));
        assert!(parse(long.as_bytes(), true).is_err());
        assert!(parse(b"{\"cmd\":\"state\"}", true).is_err());
    }

    #[test]
    fn disabled_rejects_both_commands() {
        for cmd in ["capture", "state"] {
            assert_eq!(
                parse(format!("{{\"cmd\":\"{cmd}\"}}\n").as_bytes(), false),
                Err("disabled")
            );
        }
    }

    #[test]
    fn protected_dacl_only_grants_the_current_sid() {
        assert_eq!(sddl("S-1-5-21-123"), "D:P(A;;GA;;;S-1-5-21-123)");
    }
}
