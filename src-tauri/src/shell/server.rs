use std::{io, process::Child, sync::Mutex};

// Each platform's `stop()` path needs its own imports; the split out of
// lib.rs lost these, which only a Windows build notices.
#[cfg(windows)]
use std::{os::windows::process::CommandExt as _, process::Command};
#[cfg(unix)]
use std::{
    thread,
    time::{Duration, Instant},
};

pub struct DesktopServer {
    child: Mutex<Option<Child>>,
}

/// When true, closing the main window quits the app; otherwise it hides to tray.
pub struct CloseQuits(pub Mutex<bool>);

pub struct DesktopApiToken(pub String);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

impl DesktopServer {
    #[cfg(not(feature = "custom-protocol"))]
    pub fn empty() -> Self {
        Self {
            child: Mutex::new(None),
        }
    }

    pub fn running(child: Child) -> Self {
        Self {
            child: Mutex::new(Some(child)),
        }
    }

    pub fn try_wait_child(&self) -> io::Result<Option<std::process::ExitStatus>> {
        let Ok(mut guard) = self.child.lock() else {
            return Ok(None);
        };
        let status = match guard.as_mut() {
            Some(child) => child.try_wait()?,
            None => return Ok(None),
        };
        // Drop the handle once reaped so a later `stop()` cannot signal a recycled OS PID.
        if status.is_some() {
            *guard = None;
        }
        Ok(status)
    }

    pub fn stop(&self) {
        let Ok(mut guard) = self.child.lock() else {
            return;
        };
        let Some(child) = guard.take() else { return };
        terminate_process_tree(child);
    }
}

fn terminate_process_tree(mut child: Child) {
    // Never send a signal or taskkill to a PID that has already been reaped.
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        let pid = child.id();
        unsafe {
            // The Node server owns its process group, so this also stops any
            // agent/tool subprocesses that are active when the App quits.
            libc::kill(-(pid as i32), libc::SIGTERM);
        }

        // Reap on a detached thread so the quit/exit path never blocks on the
        // Node server's shutdown. The packaged server installs no SIGTERM
        // handler, so it normally dies immediately, but any child that ignores
        // SIGTERM must not stall the UI for the full grace window. If the main
        // process exits before this thread finishes, the server's own parent
        // watchdog (desktop/server-launcher.cjs) exits it within ~1 s, so no
        // orphan is left behind either way.
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => thread::sleep(Duration::from_millis(50)),
                    Err(_) => return,
                }
            }

            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }

    #[cfg(windows)]
    {
        // taskkill /T terminates the packaged Node server and any agent/tool
        // subprocesses it started. CREATE_NO_WINDOW avoids flashing a console.
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for DesktopServer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::DesktopServer;
    use std::{
        process::{Child, Command},
        thread,
        time::{Duration, Instant},
    };

    fn spawn_exiting_child() -> Child {
        #[cfg(windows)]
        {
            Command::new("cmd.exe")
                .args(["/C", "exit", "0"])
                .spawn()
                .expect("spawn cmd.exe")
        }
        #[cfg(not(windows))]
        {
            Command::new("/bin/sh")
                .args(["-c", "exit 0"])
                .spawn()
                .expect("spawn /bin/sh")
        }
    }

    #[test]
    fn try_wait_child_clears_reaped_handle_so_stop_is_a_noop() {
        let child = spawn_exiting_child();
        let server = DesktopServer::running(child);
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut status = None;
        while Instant::now() < deadline {
            if let Some(exit) = server.try_wait_child().expect("try_wait") {
                status = Some(exit);
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(status.is_some_and(|exit| exit.success()));
        assert!(server.child.lock().unwrap().is_none());
        server.stop();
    }
}
