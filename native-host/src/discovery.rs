use crate::protocol::{CliKind, CliStatus};
use anyhow::{Result, anyhow};
use std::collections::HashSet;
use std::ffi::OsString;
use std::hash::Hasher;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(30);

fn search_dirs_cache() -> &'static Mutex<Option<(Instant, Vec<PathBuf>)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Vec<PathBuf>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn proxy_cache() -> &'static Mutex<Option<(Instant, Option<String>)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Option<String>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn cached_search_dirs() -> Vec<PathBuf> {
    if let Ok(guard) = search_dirs_cache().lock() {
        if let Some((at, dirs)) = guard.as_ref() {
            if at.elapsed() < DISCOVERY_CACHE_TTL {
                return dirs.clone();
            }
        }
    }
    let dirs = search_dirs();
    if let Ok(mut guard) = search_dirs_cache().lock() {
        *guard = Some((Instant::now(), dirs.clone()));
    }
    dirs
}

fn cached_system_proxy() -> Option<String> {
    if let Ok(guard) = proxy_cache().lock() {
        if let Some((at, proxy)) = guard.as_ref() {
            if at.elapsed() < DISCOVERY_CACHE_TTL {
                return proxy.clone();
            }
        }
    }
    let proxy = detect_system_proxy();
    if let Ok(mut guard) = proxy_cache().lock() {
        *guard = Some((Instant::now(), proxy.clone()));
    }
    proxy
}

fn search_dirs() -> Vec<PathBuf> {
    let mut dirs_list: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();

    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".local/bin",
            ".npm-global/bin",
            ".cargo/bin",
            ".bun/bin",
            ".opencode/bin",
            ".volta/bin",
            "bin",
        ] {
            dirs_list.push(home.join(rel));
        }
        for ver_root in [
            home.join(".nvm/versions/node"),
            home.join(".volta/tools/image/node"),
        ] {
            if let Ok(rd) = std::fs::read_dir(ver_root) {
                let mut bins: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
                bins.sort();
                dirs_list.extend(bins.into_iter().rev());
            }
        }
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs_list.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local_path = PathBuf::from(local);
            dirs_list.push(local_path.join("agy").join("bin"));
            dirs_list.push(local_path.join("Programs"));
            dirs_list.push(local_path.join("Microsoft").join("WinGet").join("Links"));
        }
    }

    #[cfg(not(windows))]
    {
        for sys in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            dirs_list.push(PathBuf::from(sys));
        }
    }

    let mut seen = HashSet::new();
    dirs_list.retain(|p| seen.insert(p.clone()));
    dirs_list
}

pub fn build_child_path() -> OsString {
    std::env::join_paths(cached_search_dirs()).unwrap_or_default()
}

pub fn find_cli_binary(kind: CliKind) -> Option<PathBuf> {
    let exe = kind.exe_name();
    let candidates: Vec<String> = if cfg!(windows) {
        ["exe", "cmd", "bat"]
            .iter()
            .map(|ext| format!("{exe}.{ext}"))
            .collect()
    } else {
        vec![exe.to_string()]
    };

    for dir in cached_search_dirs() {
        for name in &candidates {
            let path = dir.join(name);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

const SANDBOX_ROOT_PREFIX: &str = "sayonx-cli-sandbox-";

fn unique_token() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hasher.write_u128(nanos ^ (pid << 64) ^ (&nanos as *const u128 as u128));
    format!("{nanos:x}{:016x}", hasher.finish())
}

/// Creates a fresh per-session sandbox directory under the system temp dir.
/// Each `DriverSession` gets its own empty directory, so state left behind by a
/// previous CLI run (or pre-seeded by other software) is never visible to the next.
pub fn create_sandbox_work_dir() -> Result<PathBuf> {
    for _ in 0..8 {
        let dir = std::env::temp_dir().join(format!("{SANDBOX_ROOT_PREFIX}{}", unique_token()));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Err(anyhow!("无法创建一次性 CLI 沙箱目录（重试 8 次均冲突）"))
}

/// Removes a per-session sandbox directory. Failures never block shutdown; they are
/// reported on stderr so orphaned temp dirs stay observable.
pub fn remove_sandbox_work_dir(dir: &Path) {
    if let Err(err) = std::fs::remove_dir_all(dir) {
        if err.kind() != std::io::ErrorKind::NotFound {
            eprintln!("[sayonx-host] failed to remove sandbox dir {}: {err}", dir.display());
        }
    }
}

pub fn detect_system_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let query_reg = |value_name: &str| -> Option<String> {
            let out = std::process::Command::new("reg")
                .args([
                    "query",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                    "/v",
                    value_name,
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .output()
                .ok()?;
            Some(String::from_utf8_lossy(&out.stdout).to_string())
        };
        let enabled = query_reg("ProxyEnable")?.contains("0x1");
        if enabled {
            let server_out = query_reg("ProxyServer")?;
            let raw = server_out
                .lines()
                .find(|l| l.contains("ProxyServer"))?
                .split_whitespace()
                .last()?;
            let picked = raw
                .split(';')
                .find(|s| s.starts_with("https="))
                .or_else(|| raw.split(';').find(|s| s.starts_with("http=")))
                .unwrap_or(raw);
            let host_port = picked.split('=').next_back()?.trim();
            if !host_port.is_empty() {
                return Some(if host_port.contains("://") {
                    host_port.to_string()
                } else {
                    format!("http://{host_port}")
                });
            }
        }
    }

    #[cfg(target_os = "macos")]
    if let Some(proxy) = detect_macos_scutil_proxy() {
        return Some(proxy);
    }

    None
}

#[cfg(target_os = "macos")]
fn scutil_val<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(key) {
            let after_colon = rest.trim_start().strip_prefix(':')?;
            let val = after_colon.trim();
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn detect_macos_scutil_proxy() -> Option<String> {
    let out = std::process::Command::new("scutil")
        .arg("--proxy")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    if scutil_val(&text, "HTTPSEnable") == Some("1") {
        if let (Some(h), Some(p)) = (
            scutil_val(&text, "HTTPSProxy"),
            scutil_val(&text, "HTTPSPort"),
        ) {
            return Some(format!("http://{h}:{p}"));
        }
    }
    if scutil_val(&text, "HTTPEnable") == Some("1") {
        if let (Some(h), Some(p)) = (
            scutil_val(&text, "HTTPProxy"),
            scutil_val(&text, "HTTPPort"),
        ) {
            return Some(format!("http://{h}:{p}"));
        }
    }
    if scutil_val(&text, "SOCKSEnable") == Some("1") {
        if let (Some(h), Some(p)) = (
            scutil_val(&text, "SOCKSProxy"),
            scutil_val(&text, "SOCKSPort"),
        ) {
            return Some(format!("socks5://{h}:{p}"));
        }
    }
    None
}

/// Prepares an isolated tokio Command that never inherits stdout/stderr and hides any console window.
pub fn build_isolated_command(path: &Path, args: &[&str], work_dir: &Path) -> Command {
    let is_win_script = cfg!(windows)
        && path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));

    let mut cmd = if is_win_script {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(path);
        c
    } else {
        Command::new(path)
    };

    cmd.args(args)
        .current_dir(work_dir)
        .env("PATH", build_child_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // Put the CLI in its own process group so the whole tree (Codex node_repl helpers,
    // OpenCode MCP servers) can be terminated in one signal on macOS/Linux.
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    if let Some(proxy) = cached_system_proxy() {
        cmd.env("HTTP_PROXY", &proxy).env("HTTPS_PROXY", &proxy);
    }

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd
}

/// Kills a spawned CLI and any descendant processes created through `.cmd` shims.
pub async fn kill_process_tree(child: &mut Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let mut tk = Command::new("taskkill");
        tk.args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_millis(900), tk.status()).await;
    }
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // Children run in their own process group (see build_isolated_command), so a
        // single group signal reaps the full tree including grandchildren the CLI spawned.
        let mut gk = Command::new("kill");
        gk.args(["-KILL", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_millis(700), gk.status()).await;

        // Fallback for CLIs that escaped the group: direct children.
        let mut pk = Command::new("pkill");
        pk.args(["-KILL", "-P", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_millis(700), pk.status()).await;
    }
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(400), child.wait()).await;
}

async fn run_short_capture(path: &Path, args: &[&str]) -> Option<(bool, String)> {
    let sandbox = match create_sandbox_work_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("[sayonx-host] sandbox dir unavailable for probe: {err}");
            return None;
        }
    };
    let mut cmd = build_isolated_command(path, args, &sandbox);
    cmd.stdin(Stdio::null());
    let output = tokio::time::timeout(Duration::from_secs(6), cmd.output())
        .await
        .ok()?
        .ok()?;
    remove_sandbox_work_dir(&sandbox);
    let mut combined = String::from_utf8_lossy(&output.stdout).to_string();
    if combined.trim().is_empty() {
        combined = String::from_utf8_lossy(&output.stderr).to_string();
    }
    Some((output.status.success(), combined.trim().to_string()))
}

fn check_codex_auth_exists() -> bool {
    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        if Path::new(&codex_home).join("auth.json").is_file() {
            return true;
        }
    }
    dirs::home_dir()
        .map(|h| h.join(".codex").join("auth.json").is_file())
        .unwrap_or(false)
}

/// OpenCode can be usable without `opencode auth login`: a provider defined in
/// `opencode.jsonc` (local gateway, API key) already yields models. `auth list` only
/// reports OAuth/keyring integrations, so it is not a trustworthy readiness signal.
async fn opencode_has_usable_models(path: &Path) -> bool {
    match run_short_capture(path, &["models"]).await {
        Some((ok, txt)) => ok && !txt.trim().is_empty(),
        None => false,
    }
}

pub async fn detect_one(kind: CliKind) -> CliStatus {
    let Some(path) = find_cli_binary(kind) else {
        return CliStatus {
            kind,
            installed: false,
            path: None,
            version: None,
            login: "missing",
        };
    };

    let version = run_short_capture(&path, &["--version"])
        .await
        .and_then(|(ok, txt)| {
            if ok && !txt.is_empty() {
                Some(txt.lines().next().unwrap_or("").trim().to_string())
            } else {
                None
            }
        });

    let login = match kind {
        CliKind::Codex => {
            if let Some((ok, txt)) = run_short_capture(&path, &["login", "status"]).await {
                if ok && txt.to_lowercase().contains("logged in") {
                    "ready"
                } else if check_codex_auth_exists() {
                    "ready"
                } else {
                    "needsLogin"
                }
            } else if check_codex_auth_exists() {
                "ready"
            } else {
                "unknown"
            }
        }
        CliKind::Antigravity => {
            // `agy` exposes no non-interactive auth status command; ACP probe is the only
            // reliable signal and happens on first real request, so report "unknown" here.
            "unknown"
        }
        CliKind::Opencode => {
            if opencode_has_usable_models(&path).await {
                "ready"
            } else {
                "needsLogin"
            }
        }
    };

    CliStatus {
        kind,
        installed: true,
        path: Some(path.to_string_lossy().to_string()),
        version,
        login,
    }
}
