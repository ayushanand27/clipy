//! The agent bridge's wire protocol and its two transports, kept apart from
//! the app so they can be tested without Tauri.
//!
//! Protocol: one JSON request line per connection, one JSON response line
//! back, then the connection closes. Every request carries the per-launch
//! token from the discovery file. The Unix socket (macOS, Linux) and the
//! Windows named pipe carry exactly the same bytes; only how a client gets a
//! connection differs.

use std::future::Future;

use anyhow::{Context, Result};
use serde::de::DeserializeOwned;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

/// Longest request read. A longer line is cut here and then fails to parse.
pub(super) const MAX_REQUEST_BYTES: u64 = 64 * 1024;

/// A request that carries the bridge token.
pub(super) trait Authenticated {
    fn token(&self) -> &str;
}

pub(super) fn ok_json(value: serde_json::Value) -> String {
    serde_json::json!({ "ok": true, "data": value }).to_string()
}

pub(super) fn err_json(code: &str, message: &str) -> String {
    serde_json::json!({ "ok": false, "error": { "code": code, "message": message } }).to_string()
}

/// Whether `given` is the bridge token. The time taken depends on the
/// lengths only, never on how many leading characters are right.
pub(super) fn tokens_match(given: &str, expected: &str) -> bool {
    let (given, expected) = (given.as_bytes(), expected.as_bytes());
    if given.len() != expected.len() {
        return false;
    }
    given
        .iter()
        .zip(expected)
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

/// Answer one connection: read a request line, check its token, and write
/// `handle`'s response back as one line. A request that is not JSON, or has
/// the wrong token, is answered here and never reaches `handle`.
pub(super) async fn answer<S, R, H, F>(stream: S, token: &str, handle: H) -> Result<()>
where
    S: AsyncRead + AsyncWrite,
    R: DeserializeOwned + Authenticated,
    H: FnOnce(R) -> F,
    F: Future<Output = String>,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half).take(MAX_REQUEST_BYTES);
    let mut line = String::new();
    reader.read_line(&mut line).await.context("read request")?;

    let response = match serde_json::from_str::<R>(line.trim()) {
        Err(_) => err_json("bad_request", "request must be one JSON line"),
        Ok(req) if !tokens_match(req.token(), token) => {
            err_json("unauthorized", "bad or missing bridge token")
        }
        Ok(req) => handle(req).await,
    };

    write_half.write_all(response.as_bytes()).await.ok();
    write_half.write_all(b"\n").await.ok();
    write_half.shutdown().await.ok();
    Ok(())
}

// ---------------------------------------------------------------------------
// Unix socket (macOS, Linux)
// ---------------------------------------------------------------------------

/// Bind the socket at `socket_path` and make it 0600, so only this user can
/// connect.
#[cfg(unix)]
pub(super) fn bind_socket(socket_path: &std::path::Path) -> Result<tokio::net::UnixListener> {
    // Stale socket from a crashed previous instance blocks bind — remove it.
    // (If another live instance holds it, bind() below fails and we disable
    // the bridge for this instance rather than fighting over the socket.)
    let _ = std::fs::remove_file(socket_path);
    let listener = tokio::net::UnixListener::bind(socket_path).context("bind agent-bridge.sock")?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
            .context("chmod agent-bridge.sock")?;
    }
    Ok(listener)
}

/// Hand every accepted connection to `on_connection`.
#[cfg(unix)]
pub(super) async fn serve_socket<C>(
    listener: tokio::net::UnixListener,
    mut on_connection: C,
) -> Result<()>
where
    C: FnMut(tokio::net::UnixStream),
{
    loop {
        match listener.accept().await {
            Ok((stream, _addr)) => on_connection(stream),
            Err(err) => tracing::warn!("agent bridge accept error: {err}"),
        }
    }
}

// ---------------------------------------------------------------------------
// Named pipe (Windows)
// ---------------------------------------------------------------------------

/// `\\.\pipe\clipy-agent-bridge-<edition>-<suffix>`. The suffix is random per
/// launch, so another program cannot guess the name and create the pipe
/// first.
#[cfg(any(windows, test))]
pub(super) fn pipe_name(edition: &str, suffix: &str) -> String {
    format!(r"\\.\pipe\clipy-agent-bridge-{edition}-{suffix}")
}

/// The pipe's security descriptor: a protected DACL (nothing inherited) with
/// one entry, full access for `user_sid`. No other account is named, so no
/// other account can open the pipe, not even another user's elevated
/// process acting as itself.
#[cfg(any(windows, test))]
pub(super) fn current_user_only_sddl(user_sid: &str) -> String {
    format!("D:P(A;;GA;;;{user_sid})")
}

/// Create the first pipe instance. Fails if a pipe of that name already
/// exists, so a squatter that guessed the name is never served.
#[cfg(windows)]
pub(super) fn bind_pipe(name: &str) -> Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    pipe_security::create_instance(name, true).context("create agent bridge pipe")
}

/// A named pipe serves one client per instance: hand the connected instance
/// to `on_connection` and open the next one before waiting again.
#[cfg(windows)]
pub(super) async fn serve_pipe<C>(
    name: &str,
    mut server: tokio::net::windows::named_pipe::NamedPipeServer,
    mut on_connection: C,
) -> Result<()>
where
    C: FnMut(tokio::net::windows::named_pipe::NamedPipeServer),
{
    loop {
        let connected = server.connect().await;
        let next = pipe_security::create_instance(name, false)
            .context("create the next agent bridge pipe instance")?;
        let client = std::mem::replace(&mut server, next);
        match connected {
            Ok(()) => on_connection(client),
            Err(err) => tracing::warn!("agent bridge pipe connect error: {err}"),
        }
    }
}

#[cfg(windows)]
mod pipe_security {
    use anyhow::{Context, Result};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// One pipe instance whose DACL lets only the current user in. Built per
    /// instance: the descriptor holds raw pointers and must not be kept
    /// across an await in the Send listener task.
    pub(super) fn create_instance(name: &str, first: bool) -> Result<NamedPipeServer> {
        let sddl = super::current_user_only_sddl(&current_user_sid()?);
        let descriptor = Descriptor::from_sddl(&sddl)?;
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0 .0,
            bInheritHandle: false.into(),
        };
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first)
            .reject_remote_clients(true);
        // SAFETY: `attributes` and the descriptor it points to are alive for
        // the whole call, and CreateNamedPipeW copies what it needs.
        let server = unsafe {
            options.create_with_security_attributes_raw(
                name,
                (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
            )
        }?;
        Ok(server)
    }

    /// A security descriptor allocated by Windows, freed on drop.
    struct Descriptor(PSECURITY_DESCRIPTOR);

    impl Descriptor {
        fn from_sddl(sddl: &str) -> Result<Self> {
            let wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            // SAFETY: `wide` is NUL-terminated and outlives the call.
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    PCWSTR(wide.as_ptr()),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    None,
                )
            }
            .context("build the agent bridge pipe's security descriptor")?;
            Ok(Self(descriptor))
        }
    }

    impl Drop for Descriptor {
        fn drop(&mut self) {
            // SAFETY: allocated with LocalAlloc by the conversion above.
            unsafe {
                LocalFree(HLOCAL(self.0 .0));
            }
        }
    }

    struct Token(HANDLE);

    impl Drop for Token {
        fn drop(&mut self) {
            // SAFETY: a handle this module opened and nobody else closes.
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    /// The string SID (`S-1-5-21-…`) of the user this process runs as.
    pub(super) fn current_user_sid() -> Result<String> {
        // SAFETY: every pointer passed below points into a live local, and
        // the buffer is sized by the first GetTokenInformation call.
        unsafe {
            let mut handle = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle)
                .context("open this process's token")?;
            let token = Token(handle);

            let mut len = 0u32;
            // Expected to fail with "buffer too small"; it reports the size.
            let _ = GetTokenInformation(token.0, TokenUser, None, 0, &mut len);
            // u64 words, so the TOKEN_USER read below is aligned.
            let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
            GetTokenInformation(
                token.0,
                TokenUser,
                Some(buffer.as_mut_ptr().cast()),
                len,
                &mut len,
            )
            .context("read this process's user")?;
            let user = &*(buffer.as_ptr() as *const TOKEN_USER);

            let mut sid = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut sid).context("format the user SID")?;
            let text = sid.to_string();
            LocalFree(HLOCAL(sid.0.cast()));
            text.context("the user SID is not UTF-16")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    #[derive(Deserialize)]
    struct Request {
        token: String,
        cmd: String,
    }

    impl Authenticated for Request {
        fn token(&self) -> &str {
            &self.token
        }
    }

    /// Stands in for the app: `start` begins a take, `stop` ends it, `status`
    /// reports it. Counts the requests that got past the token check.
    #[derive(Default)]
    struct FakeApp {
        recording: AtomicBool,
        handled: AtomicUsize,
    }

    impl FakeApp {
        fn route(&self, req: Request) -> String {
            self.handled.fetch_add(1, Ordering::SeqCst);
            match req.cmd.as_str() {
                "status" => ok_json(serde_json::json!({
                    "recording": self.recording.load(Ordering::SeqCst)
                })),
                "start" if self.recording.swap(true, Ordering::SeqCst) => {
                    err_json("busy", "already recording")
                }
                "start" => ok_json(serde_json::json!({ "state": "recording" })),
                "stop" if self.recording.swap(false, Ordering::SeqCst) => {
                    ok_json(serde_json::json!({ "state": "stopped" }))
                }
                "stop" => err_json("no_session", "not recording"),
                other => err_json("unknown_cmd", other),
            }
        }

        fn handled(&self) -> usize {
            self.handled.load(Ordering::SeqCst)
        }
    }

    fn request(token: &str, cmd: &str) -> String {
        serde_json::json!({ "token": token, "cmd": cmd }).to_string()
    }

    /// Send `request` as one line and read the whole reply, which must be
    /// exactly one line.
    async fn ask<S>(mut stream: S, request: &str) -> serde_json::Value
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        stream.write_all(request.as_bytes()).await.unwrap();
        stream.write_all(b"\n").await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        assert!(reply.ends_with('\n'), "{reply:?}");
        assert_eq!(reply.matches('\n').count(), 1, "{reply:?}");
        serde_json::from_str(reply.trim()).unwrap()
    }

    /// One request over an in-memory stream, answered by `app`.
    async fn ask_in_memory(app: &Arc<FakeApp>, request: &str) -> serde_json::Value {
        let (client, server) = tokio::io::duplex(256 * 1024);
        let app = app.clone();
        let served = tokio::spawn(async move {
            answer(server, TOKEN, |req: Request| async move { app.route(req) }).await
        });
        let reply = ask(client, request).await;
        served.await.unwrap().unwrap();
        reply
    }

    fn error_code(reply: &serde_json::Value) -> &str {
        assert_eq!(reply["ok"], false, "{reply}");
        reply["error"]["code"].as_str().unwrap()
    }

    /// Bad token, then start, status and stop: what every transport must
    /// carry. `connect` opens a fresh connection for each request.
    async fn check_protocol<S, C, Fut>(app: &FakeApp, mut connect: C)
    where
        S: AsyncRead + AsyncWrite + Unpin,
        C: FnMut() -> Fut,
        Fut: Future<Output = S>,
    {
        // Same length as the real token, so only the comparison can refuse it.
        let wrong = "f".repeat(TOKEN.len());
        let refused = ask(connect().await, &request(&wrong, "start")).await;
        assert_eq!(error_code(&refused), "unauthorized");
        assert_eq!(app.handled(), 0, "a bad token must not reach the app");

        let started = ask(connect().await, &request(TOKEN, "start")).await;
        assert_eq!(started["ok"], true, "{started}");
        assert_eq!(started["data"]["state"], "recording");

        let status = ask(connect().await, &request(TOKEN, "status")).await;
        assert_eq!(status["data"]["recording"], true, "{status}");

        let stopped = ask(connect().await, &request(TOKEN, "stop")).await;
        assert_eq!(stopped["data"]["state"], "stopped", "{stopped}");

        let again = ask(connect().await, &request(TOKEN, "stop")).await;
        assert_eq!(error_code(&again), "no_session");
        assert_eq!(app.handled(), 4);
    }

    #[test]
    fn tokens_match_only_the_whole_token() {
        assert!(tokens_match(TOKEN, TOKEN));
        assert!(!tokens_match("", TOKEN));
        assert!(
            !tokens_match(&TOKEN[..31], TOKEN),
            "a prefix is not the token"
        );
        assert!(
            !tokens_match(&format!("{TOKEN}0"), TOKEN),
            "nor is a longer string"
        );
        assert!(!tokens_match(&TOKEN.replace('f', "e"), TOKEN));
        assert!(!tokens_match(&TOKEN.to_uppercase(), TOKEN));
    }

    #[tokio::test]
    async fn a_bad_or_empty_token_is_refused_before_the_app_sees_it() {
        let app = Arc::new(FakeApp::default());
        let same_length = TOKEN.replace('0', "1");
        for token in ["", "wrong", &TOKEN[1..], &same_length] {
            let reply = ask_in_memory(&app, &request(token, "start")).await;
            assert_eq!(error_code(&reply), "unauthorized", "{token:?}");
        }
        let missing = ask_in_memory(&app, r#"{"cmd":"start"}"#).await;
        assert_eq!(error_code(&missing), "bad_request");
        assert_eq!(app.handled(), 0);
        assert!(!app.recording.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_request_that_is_not_one_json_line_is_refused() {
        let app = Arc::new(FakeApp::default());
        for bad in ["", "start", "{\"token\":", "[1,2]"] {
            let reply = ask_in_memory(&app, bad).await;
            assert_eq!(error_code(&reply), "bad_request", "{bad:?}");
        }
        assert_eq!(app.handled(), 0);
    }

    #[tokio::test]
    async fn an_oversized_request_is_cut_and_refused() {
        let app = Arc::new(FakeApp::default());
        let padding = "x".repeat(MAX_REQUEST_BYTES as usize);
        let big = format!(r#"{{"token":"{TOKEN}","cmd":"status","pad":"{padding}"}}"#);
        let reply = ask_in_memory(&app, &big).await;
        assert_eq!(error_code(&reply), "bad_request");
        assert_eq!(app.handled(), 0);
    }

    #[tokio::test]
    async fn start_and_stop_round_trip_in_memory() {
        let app = Arc::new(FakeApp::default());
        let served = app.clone();
        check_protocol(&app, move || {
            let app = served.clone();
            async move {
                let (client, server) = tokio::io::duplex(64 * 1024);
                tokio::spawn(async move {
                    answer(server, TOKEN, |req: Request| async move { app.route(req) }).await
                });
                client
            }
        })
        .await;
    }

    #[test]
    fn the_windows_pipe_name_is_per_edition_and_launch() {
        assert_eq!(
            pipe_name("cloud", "0123abcd"),
            r"\\.\pipe\clipy-agent-bridge-cloud-0123abcd"
        );
        assert_ne!(pipe_name("cloud", "a"), pipe_name("local", "a"));
    }

    #[test]
    fn the_pipe_dacl_names_only_the_current_user() {
        let sid = "S-1-5-21-1004336348-1177238915-682003330-512";
        let sddl = current_user_only_sddl(sid);
        assert!(
            sddl.starts_with("D:P"),
            "inherited entries must not apply: {sddl}"
        );
        assert_eq!(sddl.matches("(A;").count(), 1, "one allow entry: {sddl}");
        assert!(sddl.ends_with(&format!(";{sid})")), "{sddl}");
        for other in ["WD", "AU", "BA", "SY", "AN", "IU", "NU", "OW", "CO"] {
            assert!(
                !sddl.contains(&format!(";{other})")),
                "{other} must not get access: {sddl}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_socket_is_private_and_carries_the_protocol() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent-bridge.sock");
        std::fs::write(&path, b"stale").unwrap();
        let listener = bind_socket(&path).expect("binds over a stale file");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let app = Arc::new(FakeApp::default());
        let served = app.clone();
        tokio::spawn(serve_socket(listener, move |stream| {
            let app = served.clone();
            tokio::spawn(async move {
                answer(stream, TOKEN, |req: Request| async move { app.route(req) }).await
            });
        }));
        check_protocol(&app, || {
            let path = path.clone();
            async move { tokio::net::UnixStream::connect(&path).await.unwrap() }
        })
        .await;
    }

    #[cfg(windows)]
    fn test_pipe_name() -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        pipe_name("test", &format!("{}-{nanos}", std::process::id()))
    }

    /// Open the pipe, waiting while every instance is busy.
    #[cfg(windows)]
    async fn open_pipe(name: &str) -> tokio::net::windows::named_pipe::NamedPipeClient {
        use tokio::net::windows::named_pipe::ClientOptions;
        const ERROR_PIPE_BUSY: i32 = 231;
        for _ in 0..100 {
            match ClientOptions::new().open(name) {
                Ok(client) => return client,
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                Err(err) => panic!("open {name}: {err}"),
            }
        }
        panic!("{name} stayed busy");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn the_pipe_carries_the_protocol() {
        let name = test_pipe_name();
        let server = bind_pipe(&name).expect("creates the pipe");
        let app = Arc::new(FakeApp::default());
        let served = app.clone();
        let loop_name = name.clone();
        tokio::spawn(async move {
            serve_pipe(&loop_name, server, move |client| {
                let app = served.clone();
                tokio::spawn(async move {
                    answer(client, TOKEN, |req: Request| async move { app.route(req) }).await
                });
            })
            .await
        });
        check_protocol(&app, || {
            let name = name.clone();
            async move { open_pipe(&name).await }
        })
        .await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_second_bridge_cannot_take_a_pipe_name_in_use() {
        let name = test_pipe_name();
        let _first = bind_pipe(&name).expect("creates the pipe");
        assert!(
            bind_pipe(&name).is_err(),
            "first_pipe_instance must refuse a taken name"
        );
    }

    #[cfg(windows)]
    #[test]
    fn the_current_user_has_a_sid() {
        let sid = pipe_security::current_user_sid().expect("reads this process's user");
        assert!(sid.starts_with("S-1-5-"), "{sid}");
    }
}
