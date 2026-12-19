use std::{io, mem::size_of, time::Duration};

use serde_json::json;
use tauri::{async_runtime, AppHandle};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    time::timeout,
};
use windows::Win32::{
    Foundation::{LocalFree, HANDLE, HLOCAL},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
    System::WindowsProgramming::GetUserNameW,
};
use windows_core::{Owned, HSTRING, PWSTR};

use super::{parse, sddl, webview, MAX_LINE, SERVER};

fn current_sid() -> windows_core::Result<String> {
    // TokenUser writes a TOKEN_USER followed by its SID into the same buffer.
    #[repr(C)]
    #[derive(Default)]
    struct User {
        info: TOKEN_USER,
        sid: [u32; SECURITY_MAX_SID_SIZE as usize / 4],
    }
    let mut user = User::default();
    let mut handle = HANDLE::default();
    let mut sid = PWSTR::null();
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle)?;
        let handle = Owned::new(handle);
        GetTokenInformation(
            *handle,
            TokenUser,
            Some((&raw mut user).cast()),
            size_of::<User>() as u32,
            &mut 0,
        )?;
        ConvertSidToStringSidW(user.info.User.Sid, &mut sid)?;
        let value = sid.to_string();
        LocalFree(Some(HLOCAL(sid.0.cast())));
        Ok(value?)
    }
}

pub(super) struct Listener {
    sid: String,
    name: String,
    server: NamedPipeServer,
}

// Match Node's os.userInfo().username. FNV-1a is only for discovery.
fn pipe_name(username: &str) -> String {
    let hash = username.bytes().fold(0x811c9dc5u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(0x01000193)
    });
    format!(r"\\.\pipe\pi-agent-desktop-debug-{hash:08x}")
}

#[test]
fn pipe_name_matches_the_node_client() {
    assert_eq!(
        pipe_name("用户"),
        r"\\.\pipe\pi-agent-desktop-debug-1be4cbb9"
    );
}

fn create(name: &str, sid: &str, first: bool) -> io::Result<NamedPipeServer> {
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // CreateNamedPipe copies the descriptor. Never fall back to a default DACL.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            &HSTRING::from(sddl(sid)),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(io::Error::other)?;
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        let result = ServerOptions::new()
            .reject_remote_clients(true)
            .first_pipe_instance(first)
            .create_with_security_attributes_raw(name, (&raw mut attributes).cast());
        LocalFree(Some(HLOCAL(descriptor.0)));
        result
    }
}

pub(super) fn bind() -> Result<Listener, String> {
    let sid = current_sid().map_err(|err| err.to_string())?;
    let mut user = [0u16; 257]; // UNLEN + terminator
    let mut len = user.len() as u32;
    unsafe { GetUserNameW(Some(PWSTR(user.as_mut_ptr())), &mut len) }
        .map_err(|err| err.to_string())?;
    let name = pipe_name(&String::from_utf16_lossy(&user[..len as usize - 1]));
    let runtime = async_runtime::handle();
    let _guard = runtime.inner().enter();
    let server = create(&name, &sid, true).map_err(|err| err.to_string())?;
    Ok(Listener { name, sid, server })
}

pub(super) fn serve(app: AppHandle, mut listener: Listener) -> async_runtime::JoinHandle<()> {
    async_runtime::spawn(async move {
        loop {
            // Keep ownership of the name between clients. Process one request
            // at a time, with a deadline for stalled readers and writers.
            if listener.server.connect().await.is_err() {
                break;
            }
            let Ok(next) = create(&listener.name, &listener.sid, false) else {
                break;
            };
            let client = std::mem::replace(&mut listener.server, next);
            let _ = timeout(Duration::from_secs(15), exchange(&app, client)).await;
        }
        crate::logging::desktop_log(&app, "desktop debug pipe stopped");
    })
}

async fn exchange(app: &AppHandle, mut client: NamedPipeServer) -> io::Result<()> {
    let mut line = Vec::new();
    BufReader::new((&mut client).take(MAX_LINE as u64 + 1))
        .read_until(b'\n', &mut line)
        .await?;
    let enabled = SERVER.lock().unwrap().is_some();
    let result = match parse(&line, enabled) {
        Ok(cmd) => webview::request(app, cmd).await,
        Err(error) => Err(error),
    };
    let response = result.unwrap_or_else(|error| json!({ "error": error }));
    let mut bytes = serde_json::to_vec(&response)?;
    bytes.push(b'\n');
    client.write_all(&bytes).await
}
