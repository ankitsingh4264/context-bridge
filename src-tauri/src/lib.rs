pub mod db;
pub mod hygiene;
pub mod models;
pub mod watcher;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{LogicalSize, Manager, PhysicalPosition, State, WebviewWindow};

use crate::db::{default_db_path, MeldStore, NewObservation};
use crate::hygiene::{append_pitfalls_to_rules, build_handoff_packet};
use crate::models::{
    HandoffPacket, HandoffRequest, HandoffSummary, PluginInstallResult, SessionSnapshot,
};
use crate::watcher::{start_background_watcher, SessionRegistry};

const COLLAPSED_WIDTH: f64 = 288.0;
const COLLAPSED_HEIGHT: f64 = 148.0;
const EXPANDED_WIDTH: f64 = 476.0;
const EXPANDED_HEIGHT: f64 = 720.0;
const SCREEN_MARGIN: f64 = 20.0;

pub struct AppState {
    pub registry: Arc<SessionRegistry>,
    pub store: Mutex<MeldStore>,
    pub manual_hide: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayVisibilityDecision {
    Show,
    Hide,
    KeepCurrent,
}

/// Decides whether Meld's floating overlay should be visible for the currently frontmost macOS app.
/// - Always visible over Antigravity (App or IDE) and Claude Desktop.
/// - Visible over terminals and code editors when Claude Code is actively running or live.
/// - Preserves current state if Meld itself briefly holds focus.
/// - Hidden over all other apps (browsers, Finder, Slack, etc.).
pub fn classify_frontmost_app(
    bundle_id: Option<&str>,
    app_name: Option<&str>,
    is_self_pid: bool,
    claude_code_active: bool,
) -> OverlayVisibilityDecision {
    let bid = bundle_id.unwrap_or("").trim().to_lowercase();
    let name = app_name.unwrap_or("").trim().to_lowercase();

    if is_self_pid
        || bid == "com.contextbridge.overlay"
        || bid == "com.meld.overlay"
        || name == "context bridge"
        || name == "meld"
    {
        return OverlayVisibilityDecision::KeepCurrent;
    }

    if bid.contains("antigravity")
        || name.contains("antigravity")
        || bid.contains("anthropic")
        || bid.contains("claude")
        || name == "claude"
        || name.contains("claude code")
    {
        return OverlayVisibilityDecision::Show;
    }

    let is_terminal_or_editor = matches!(
        bid.as_str(),
        "com.apple.terminal"
            | "com.googlecode.iterm2"
            | "com.mitchellh.ghostty"
            | "dev.warp.warp-stable"
            | "dev.warp.warp"
            | "net.kovidgoyal.kitty"
            | "org.alacritty"
            | "io.alacritty"
            | "com.github.wez.wezterm"
            | "co.zeit.hyper"
            | "com.microsoft.vscode"
            | "com.microsoft.vscodeinsiders"
            | "com.todesktop.230313mzl4w4u92"
            | "dev.zed.zed"
    ) || matches!(
        name.as_str(),
        "terminal" | "iterm2" | "ghostty" | "warp" | "kitty" | "alacritty" | "wezterm" | "hyper"
    );

    if is_terminal_or_editor && claude_code_active {
        return OverlayVisibilityDecision::Show;
    }

    OverlayVisibilityDecision::Hide
}

#[cfg(target_os = "macos")]
fn check_claude_cli_process() -> bool {
    Command::new("pgrep")
        .args(["-x", "claude"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn read_frontmost_macos_app() -> (Option<String>, Option<String>, bool) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use std::ffi::CStr;
    use std::os::raw::c_char;

    unsafe fn nsstring_to_rust(ns_str: *mut AnyObject) -> Option<String> {
        if ns_str.is_null() {
            return None;
        }
        let c_ptr: *const c_char = msg_send![ns_str, UTF8String];
        if c_ptr.is_null() {
            return None;
        }
        CStr::from_ptr(c_ptr).to_str().ok().map(|s| s.to_string())
    }

    unsafe {
        let ws: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        if ws.is_null() {
            return (None, None, false);
        }
        let app: *mut AnyObject = msg_send![ws, frontmostApplication];
        if app.is_null() {
            return (None, None, false);
        }
        let pid: i32 = msg_send![app, processIdentifier];
        let bid_obj: *mut AnyObject = msg_send![app, bundleIdentifier];
        let name_obj: *mut AnyObject = msg_send![app, localizedName];
        let is_self = pid == std::process::id() as i32;
        (nsstring_to_rust(bid_obj), nsstring_to_rust(name_obj), is_self)
    }
}

#[cfg(target_os = "macos")]
fn start_foreground_app_watcher(
    app_handle: tauri::AppHandle,
    registry: Arc<SessionRegistry>,
    manual_hide: Arc<AtomicBool>,
    overlay_shown: Arc<AtomicBool>,
    has_positioned: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        let mut last_cli_check = Instant::now() - Duration::from_secs(10);
        let mut cached_cli_running = false;

        loop {
            std::thread::sleep(Duration::from_millis(250));

            if manual_hide.load(Ordering::Relaxed) {
                continue;
            }

            let live_cc_session = registry.has_live_claude_code();
            let claude_active = if live_cc_session {
                true
            } else {
                if last_cli_check.elapsed() >= Duration::from_secs(2) {
                    cached_cli_running = check_claude_cli_process();
                    last_cli_check = Instant::now();
                }
                cached_cli_running
            };

            let app_clone = app_handle.clone();
            let manual_clone = Arc::clone(&manual_hide);
            let shown_clone = Arc::clone(&overlay_shown);
            let positioned_clone = Arc::clone(&has_positioned);

            let _ = app_handle.run_on_main_thread(move || {
                if manual_clone.load(Ordering::Relaxed) {
                    return;
                }
                let Some(win) = app_clone.get_webview_window("main") else {
                    return;
                };
                let (bid, name, is_self) = read_frontmost_macos_app();
                let decision = classify_frontmost_app(
                    bid.as_deref(),
                    name.as_deref(),
                    is_self,
                    claude_active,
                );
                let currently_shown = shown_clone.load(Ordering::Relaxed);

                match decision {
                    OverlayVisibilityDecision::Show if !currently_shown => {
                        configure_macos_overlay(&win, true);
                        if !positioned_clone.swap(true, Ordering::Relaxed) {
                            position_window_bottom_right(&win);
                        }
                        shown_clone.store(true, Ordering::Relaxed);
                        eprintln!(
                            "[meld-macos] auto-show (frontmost={:?} / {:?})",
                            bid, name
                        );
                    }
                    OverlayVisibilityDecision::Hide if currently_shown => {
                        hide_macos_overlay(&win);
                        shown_clone.store(false, Ordering::Relaxed);
                        eprintln!(
                            "[meld-macos] auto-hide (frontmost={:?} / {:?})",
                            bid, name
                        );
                    }
                    _ => {}
                }
            });
        }
    });
}

fn copy_to_clipboard_native(text: &str) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = Command::new("pbcopy")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
    }
}

fn position_window_bottom_right(window: &WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let wa = monitor.work_area();
        let margin_phys = (SCREEN_MARGIN * scale).round() as i32;
        let current_size = window.outer_size().ok();
        let width_phys = current_size
            .map(|s| s.width as i32)
            .filter(|&w| w > 0)
            .unwrap_or_else(|| (COLLAPSED_WIDTH * scale).round() as i32);
        let height_phys = current_size
            .map(|s| s.height as i32)
            .filter(|&h| h > 0)
            .unwrap_or_else(|| (COLLAPSED_HEIGHT * scale).round() as i32);

        let x = (wa.position.x + wa.size.width as i32 - width_phys - margin_phys)
            .max(wa.position.x);
        let y = (wa.position.y + wa.size.height as i32 - height_phys - margin_phys)
            .max(wa.position.y);

        let _ = window.set_position(PhysicalPosition::new(x, y));
        eprintln!(
            "[meld-macos] positioned bottom-right: pos=({x},{y}) size=({width_phys}x{height_phys}) wa=({},{},{}x{}) scale={scale}",
            wa.position.x, wa.position.y, wa.size.width, wa.size.height
        );
    }
}

#[cfg(target_os = "macos")]
fn meld_panel_class() -> &'static objc2::runtime::AnyClass {
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{class, sel};
    use std::sync::OnceLock;

    static PANEL_CLS: OnceLock<&'static AnyClass> = OnceLock::new();
    PANEL_CLS.get_or_init(|| {
        if let Some(existing) = AnyClass::get(c"MeldOverlayPanel") {
            return existing;
        }
        let mut builder = ClassBuilder::new(c"MeldOverlayPanel", class!(NSPanel))
            .expect("Failed to register MeldOverlayPanel Objective-C class");

        extern "C" fn can_become_key_window(_this: *mut AnyObject, _cmd: Sel) -> Bool {
            Bool::YES
        }
        extern "C" fn can_become_main_window(_this: *mut AnyObject, _cmd: Sel) -> Bool {
            Bool::NO
        }

        unsafe {
            builder.add_method(
                sel!(canBecomeKeyWindow),
                can_become_key_window as extern "C" fn(*mut AnyObject, Sel) -> Bool,
            );
            builder.add_method(
                sel!(canBecomeMainWindow),
                can_become_main_window as extern "C" fn(*mut AnyObject, Sel) -> Bool,
            );
        }
        builder.register()
    })
}

#[cfg(target_os = "macos")]
fn configure_macos_overlay(window: &WebviewWindow, order_front: bool) {
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};

    if let Ok(ns_window_ptr) = window.ns_window() {
        let ns_window = ns_window_ptr as *mut AnyObject;
        if !ns_window.is_null() {
            unsafe {
                // Convert Tauri's NSWindow into a non-activating NSPanel once.
                // Both NSWindow and NSPanel share identical AppKit instance size (528 bytes),
                // and NSPanel + NonactivatingPanel lets Meld float on top of native macOS
                // Fullscreen Spaces (like Antigravity) without switching back to Desktop.
                let is_panel: Bool = msg_send![ns_window, isKindOfClass: class!(NSPanel)];
                if !is_panel.as_bool() {
                    let panel_cls = meld_panel_class();
                    objc2::ffi::object_setClass(ns_window, panel_cls);
                }

                // NSWindowStyleMaskBorderless (0) | NSWindowStyleMaskNonactivatingPanel (1 << 7)
                let style_mask: usize = 1 << 7;
                let _: () = msg_send![ns_window, setStyleMask: style_mask];
                let _: () = msg_send![ns_window, setFloatingPanel: Bool::YES];
                let _: () = msg_send![ns_window, setBecomesKeyOnlyIfNeeded: Bool::YES];
                let _: () = msg_send![ns_window, setWorksWhenModal: Bool::YES];
                let _: () = msg_send![ns_window, setHidesOnDeactivate: Bool::NO];
                let _: () = msg_send![ns_window, setCanHide: Bool::NO];
                let _: () = msg_send![ns_window, setHasShadow: Bool::NO];
                let _: () = msg_send![ns_window, setOpaque: Bool::NO];

                // CanJoinAllSpaces (1 << 0) | Stationary (1 << 4) | IgnoresCycle (1 << 6) | FullScreenAuxiliary (1 << 8)
                let behavior: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);
                let _: () = msg_send![ns_window, setCollectionBehavior: behavior];

                // NSPopUpMenuWindowLevel (101) floats cleanly above Antigravity, Electron layers, and fullscreen Spaces
                let level: isize = 101;
                let _: () = msg_send![ns_window, setLevel: level];

                if order_front {
                    let _: () = msg_send![ns_window, orderFrontRegardless];
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn hide_macos_overlay(window: &WebviewWindow) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    if let Ok(ns_window_ptr) = window.ns_window() {
        let ns_window = ns_window_ptr as *mut AnyObject;
        if !ns_window.is_null() {
            unsafe {
                let null_sender: *mut AnyObject = std::ptr::null_mut();
                let _: () = msg_send![ns_window, orderOut: null_sender];
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn log_macos_overlay_state(window: &WebviewWindow) {
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};

    if let Ok(ns_window_ptr) = window.ns_window() {
        let ns_window = ns_window_ptr as *mut AnyObject;
        if !ns_window.is_null() {
            unsafe {
                let visible: Bool = msg_send![ns_window, isVisible];
                let on_active: Bool = msg_send![ns_window, isOnActiveSpace];
                let level: isize = msg_send![ns_window, level];
                let cb: usize = msg_send![ns_window, collectionBehavior];
                let mask: usize = msg_send![ns_window, styleMask];
                let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
                let policy: isize = msg_send![ns_app, activationPolicy];
                eprintln!(
                    "[meld-macos] overlay ready: visible={} onActiveSpace={} level={} cb={} mask={} policy={}",
                    visible.as_bool(),
                    on_active.as_bool(),
                    level,
                    cb,
                    mask,
                    policy
                );
            }
        }
    }
}

#[tauri::command]
fn get_sessions(state: State<'_, AppState>) -> Result<Vec<SessionSnapshot>, String> {
    let snapshots = state.registry.list_snapshots();
    // Sync active live snapshots into shared SQLite store for MCP visibility
    if let Ok(store) = state.store.lock() {
        for snap in &snapshots {
            if snap.is_live {
                let _ = store.upsert_session(snap, 0, None);
            }
        }
    }
    Ok(snapshots)
}

#[tauri::command]
fn set_panel_expanded(window: WebviewWindow, expanded: bool) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let current_pos = window
        .outer_position()
        .map_err(|e| format!("Failed reading window position: {e}"))?;
    let current_size = window
        .outer_size()
        .map_err(|e| format!("Failed reading window size: {e}"))?;

    let (target_w, target_h) = if expanded {
        (EXPANDED_WIDTH, EXPANDED_HEIGHT)
    } else {
        (COLLAPSED_WIDTH, COLLAPSED_HEIGHT)
    };

    let target_w_phys = (target_w * scale).round() as i32;
    let target_h_phys = (target_h * scale).round() as i32;

    // Keep the bottom-right corner anchored as the overlay grows/shrinks
    let anchor_right = current_pos.x + current_size.width as i32;
    let anchor_bottom = current_pos.y + current_size.height as i32;

    let mut new_x = anchor_right - target_w_phys;
    let mut new_y = anchor_bottom - target_h_phys;

    if let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten())
    {
        let wa = monitor.work_area();
        let min_x = wa.position.x + (8.0 * scale).round() as i32;
        let min_y = wa.position.y + (8.0 * scale).round() as i32;
        let max_x = (wa.position.x + wa.size.width as i32 - target_w_phys).max(min_x);
        let max_y = (wa.position.y + wa.size.height as i32 - target_h_phys).max(min_y);
        new_x = new_x.clamp(min_x, max_x);
        new_y = new_y.clamp(min_y, max_y);
    }

    if expanded {
        window
            .set_position(PhysicalPosition::new(new_x, new_y))
            .map_err(|e| format!("Failed moving expanded window: {e}"))?;
        window
            .set_size(LogicalSize::new(target_w, target_h))
            .map_err(|e| format!("Failed resizing expanded window: {e}"))?;
    } else {
        window
            .set_size(LogicalSize::new(target_w, target_h))
            .map_err(|e| format!("Failed resizing collapsed window: {e}"))?;
        window
            .set_position(PhysicalPosition::new(new_x, new_y))
            .map_err(|e| format!("Failed positioning collapsed window: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    configure_macos_overlay(&window, true);

    Ok(())
}

#[tauri::command]
fn build_handoff_preview(
    state: State<'_, AppState>,
    request: HandoffRequest,
) -> Result<HandoffPacket, String> {
    let entry = state
        .registry
        .find_entry(&request.session_id)
        .ok_or_else(|| format!("Session not found: {}", request.session_id))?;

    Ok(build_handoff_packet(&entry.snapshot, &entry.details, &request))
}

#[tauri::command]
fn transfer_handoff(
    state: State<'_, AppState>,
    request: HandoffRequest,
) -> Result<HandoffPacket, String> {
    let entry = state
        .registry
        .find_entry(&request.session_id)
        .ok_or_else(|| format!("Session not found: {}", request.session_id))?;

    let mut packet = build_handoff_packet(&entry.snapshot, &entry.details, &request);

    // Optional safe rules append (GEMINI.md / CLAUDE.md)
    if request.save_pitfalls_to_rules && !packet.ruled_out.is_empty() && !packet.workspace_path.is_empty() {
        let ws_path = Path::new(&packet.workspace_path);
        if ws_path.exists() && ws_path.is_dir() {
            if let Ok((saved_path, saved_count)) =
                append_pitfalls_to_rules(ws_path, request.target_harness, &packet.ruled_out)
            {
                packet.rules_saved_path = Some(saved_path);
                packet.rules_saved_count = Some(saved_count);
            }
        }
    }

    // Persist session + handoff + distilled observations into shared SQLite WAL store
    {
        let store = state
            .store
            .lock()
            .map_err(|_| "Failed acquiring SQLite store lock".to_string())?;
        let _ = store.upsert_session(&entry.snapshot, 0, None);
        store.save_handoff(&packet)?;

        for dec in &packet.decisions {
            let _ = store.save_observation(
                &NewObservation {
                    session_id: Some(&entry.snapshot.id),
                    workspace_path: &packet.workspace_path,
                    harness: entry.snapshot.harness,
                    kind: "decision",
                    title: dec,
                    narrative: dec,
                    facts: std::slice::from_ref(dec),
                    files: &packet.files,
                    verify_cmd: if packet.verify_cmd.is_empty() {
                        None
                    } else {
                        Some(&packet.verify_cmd)
                    },
                    raw_ref: None,
                    superseded_by: None,
                },
                false,
            );
        }

        for dead_end in &packet.ruled_out {
            let _ = store.save_observation(
                &NewObservation {
                    session_id: Some(&entry.snapshot.id),
                    workspace_path: &packet.workspace_path,
                    harness: entry.snapshot.harness,
                    kind: "dead_end",
                    title: dead_end,
                    narrative: dead_end,
                    facts: std::slice::from_ref(dead_end),
                    files: &packet.files,
                    verify_cmd: None,
                    raw_ref: None,
                    superseded_by: None,
                },
                false,
            );
        }
    }

    // Best-effort native macOS clipboard copy (non-fatal)
    copy_to_clipboard_native(&packet.rendered_md);

    Ok(packet)
}

#[tauri::command]
fn list_handoffs(
    state: State<'_, AppState>,
    workspace_path: Option<String>,
) -> Result<Vec<HandoffSummary>, String> {
    let store = state
        .store
        .lock()
        .map_err(|_| "Failed acquiring SQLite store lock".to_string())?;
    store.list_handoffs(workspace_path.as_deref(), 25)
}

fn claude_code_is_detected(home: &Path) -> bool {
    if home.join(".claude").exists()
        || home.join(".claude.json").exists()
        || home.join(".config").join("claude").exists()
    {
        return true;
    }
    Command::new("which")
        .arg("claude")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn resolve_repo_root() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            starts.push(parent.to_path_buf());
        }
    }

    for start in starts {
        for ancestor in start.ancestors() {
            if ancestor.join("plugin").join("install-plugin.mjs").exists()
                || ancestor
                    .join("dist-mcp")
                    .join("mcp")
                    .join("server.js")
                    .exists()
            {
                return Some(ancestor.to_path_buf());
            }
        }
    }
    None
}

fn write_plugin_bundle_direct(
    home: &Path,
    install_claude: bool,
    db_path: &Path,
    mcp_entry: &str,
) -> Result<PluginInstallResult, String> {
    let plugin_dir = home
        .join(".gemini")
        .join("config")
        .join("plugins")
        .join("meld");
    let rules_dir = plugin_dir.join("rules");
    let assets_dir = plugin_dir.join("assets");
    fs::create_dir_all(&rules_dir).map_err(|e| format!("Failed creating plugin dirs: {e}"))?;
    fs::create_dir_all(&assets_dir).map_err(|e| format!("Failed creating assets dir: {e}"))?;

    let plugin_json = json!({
        "$schema": "https://antigravity.google/schemas/v1/plugin.json",
        "name": "meld",
        "displayName": "Context Bridge",
        "version": "0.1.0",
        "description": "Local working memory, context-rot detection, and lossless cross-session handoff packets.",
        "logo": "assets/logo.svg",
        "author": { "name": "Context Bridge" },
        "license": "MIT",
        "keywords": ["memory", "context", "handoff", "mcp"],
        "suggestedPrompts": [
            "Load the latest Meld handoff packet for this workspace",
            "Save a Meld checkpoint of our current architecture decisions and ruled-out dead ends"
        ]
    });

    let mcp_config = json!({
        "mcpServers": {
            "meld": {
                "command": "node",
                "args": ["--no-warnings", mcp_entry],
                "env": {
                    "MELD_HARNESS": "antigravity",
                    "MELD_DB_PATH": db_path.to_string_lossy()
                },
                "timeoutSeconds": 60,
                "tools": {
                    "meld_get_handoff": { "eager": true },
                    "meld_save_checkpoint": { "eager": true }
                }
            }
        }
    });

    let rules_md = r#"---
trigger: model_decision
description: Save or recall Meld working memory and cross-session handoff packets
---

# Meld Working Memory Rules

- When resuming a task or starting a fresh chat after a handoff, call `meld_get_handoff` first.
- Use 3-layer progressive recall: `meld_search` (compact index) -> `meld_timeline` -> `meld_get_details`.
- Before ending a complex debugging session or discarding a failed path, call `meld_save_checkpoint` to persist decisions and dead ends.
"#;

    let logo_svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <circle cx="32" cy="32" r="28" fill="#0A0B0E" stroke="#34D399" stroke-width="3"/>
  <circle cx="32" cy="34" r="14" fill="#E8ECF4"/>
  <path d="M24 34c2-3 4-3 6 0M34 34c2-3 4-3 6 0" stroke="#0A0B0E" stroke-width="2.5" stroke-linecap="round" fill="none"/>
  <line x1="32" y1="20" x2="32" y2="12" stroke="#E8ECF4" stroke-width="2.5"/>
  <circle cx="32" cy="11" r="3" fill="#34D399"/>
</svg>
"##;

    fs::write(
        plugin_dir.join("plugin.json"),
        serde_json::to_string_pretty(&plugin_json).unwrap(),
    )
    .map_err(|e| format!("Failed writing plugin.json: {e}"))?;
    fs::write(
        plugin_dir.join("mcp_config.json"),
        serde_json::to_string_pretty(&mcp_config).unwrap(),
    )
    .map_err(|e| format!("Failed writing mcp_config.json: {e}"))?;
    fs::write(rules_dir.join("meld.md"), rules_md)
        .map_err(|e| format!("Failed writing rules/meld.md: {e}"))?;
    fs::write(assets_dir.join("logo.svg"), logo_svg)
        .map_err(|e| format!("Failed writing assets/logo.svg: {e}"))?;

    if install_claude {
        let claude_json_path = home.join(".claude.json");
        let mut root: Value = if claude_json_path.exists() {
            fs::read_to_string(&claude_json_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}))
        } else {
            json!({})
        };

        if !root.is_object() {
            root = json!({});
        }
        let servers = root
            .as_object_mut()
            .unwrap()
            .entry("mcpServers")
            .or_insert_with(|| json!({}));
        if let Some(map) = servers.as_object_mut() {
            map.insert(
                "meld".to_string(),
                json!({
                    "type": "stdio",
                    "command": "node",
                    "args": ["--no-warnings", mcp_entry],
                    "env": {
                        "MELD_DB_PATH": db_path.to_string_lossy()
                    }
                }),
            );
        }

        let tmp = home.join(".claude.json.meld.tmp");
        fs::write(&tmp, serde_json::to_string_pretty(&root).unwrap())
            .map_err(|e| format!("Failed writing temp .claude.json: {e}"))?;
        fs::rename(&tmp, &claude_json_path)
            .map_err(|e| format!("Failed atomically updating .claude.json: {e}"))?;
    }

    let claude_detected = claude_code_is_detected(home);
    let claude_cmd = format!("claude mcp add meld -- node --no-warnings {mcp_entry}");

    Ok(PluginInstallResult {
        antigravity_plugin_dir: plugin_dir.to_string_lossy().to_string(),
        antigravity_installed: true,
        claude_code_detected: claude_detected,
        claude_code_command: claude_cmd,
        db_path: db_path.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn install_plugin(install_claude: Option<bool>) -> Result<PluginInstallResult, String> {
    let want_claude = install_claude.unwrap_or(false);
    let home = dirs::home_dir().ok_or_else(|| "Unable to resolve user home directory".to_string())?;
    let db_path = default_db_path();
    let repo_root = resolve_repo_root();
    let script_path = repo_root
        .as_ref()
        .map(|r| r.join("plugin").join("install-plugin.mjs"));
    let mcp_entry_path = repo_root
        .as_ref()
        .map(|r| r.join("dist-mcp").join("mcp").join("server.js"))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("dist-mcp")
                .join("mcp")
                .join("server.js")
        });
    let mcp_entry = mcp_entry_path.to_string_lossy().to_string();

    if let Some(ref script_path) = script_path {
        if script_path.exists() {
            let mut cmd = Command::new("node");
            cmd.arg(script_path);
            if want_claude {
                cmd.arg("--claude");
            }
            cmd.arg("--json");

            if let Ok(output) = cmd.output() {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    if let Ok(parsed) = serde_json::from_str::<PluginInstallResult>(stdout.trim()) {
                        return Ok(parsed);
                    }
                    let plugin_dir = home
                        .join(".gemini")
                        .join("config")
                        .join("plugins")
                        .join("meld");
                    return Ok(PluginInstallResult {
                        antigravity_plugin_dir: plugin_dir.to_string_lossy().to_string(),
                        antigravity_installed: plugin_dir.join("plugin.json").exists(),
                        claude_code_detected: claude_code_is_detected(&home),
                        claude_code_command: format!(
                            "claude mcp add meld -- node --no-warnings {mcp_entry}"
                        ),
                        db_path: db_path.to_string_lossy().to_string(),
                    });
                }
            }
        }
    }

    write_plugin_bundle_direct(&home, want_claude, &db_path, &mcp_entry)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let registry = Arc::new(SessionRegistry::new());
    let store = MeldStore::open(None).expect("Failed to initialize Meld SQLite store");
    let manual_hide = Arc::new(AtomicBool::new(false));
    let overlay_shown = Arc::new(AtomicBool::new(false));
    let has_positioned = Arc::new(AtomicBool::new(false));

    let manual_hide_tray = Arc::clone(&manual_hide);
    let overlay_shown_tray = Arc::clone(&overlay_shown);
    let has_positioned_tray = Arc::clone(&has_positioned);
    let manual_hide_ready = Arc::clone(&manual_hide);
    let overlay_shown_ready = Arc::clone(&overlay_shown);
    let has_positioned_ready = Arc::clone(&has_positioned);
    let registry_ready = Arc::clone(&registry);

    tauri::Builder::default()
        .manage(AppState {
            registry: Arc::clone(&registry),
            store: Mutex::new(store),
            manual_hide: Arc::clone(&manual_hide),
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                // Accessory policy allows Meld to float over Antigravity and fullscreen Spaces
                // without being pushed to the Desktop Space or stealing Space focus.
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            if let Some(window) = app.get_webview_window("main") {
                position_window_bottom_right(&window);
                // On macOS, keep the window hidden until RunEvent::Ready so Tao's
                // applicationDidFinishLaunching hook applies ActivationPolicy::Accessory
                // first and does not force-activate a regular window on Desktop Space 1.
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = window.show();
                }
            }

            // Lightweight tray menu so users can always restore, re-anchor, or quit the frameless overlay
            let toggle_item = MenuItem::with_id(app, "toggle", "Show / Hide Context Bridge", true, None::<&str>)?;
            let snap_item = MenuItem::with_id(app, "snap", "Snap to Bottom-Right", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit Context Bridge", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&toggle_item, &snap_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Context Bridge")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "toggle" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let is_currently_shown = overlay_shown_tray.load(Ordering::Relaxed)
                                || win.is_visible().unwrap_or(false);
                            if is_currently_shown {
                                manual_hide_tray.store(true, Ordering::Relaxed);
                                overlay_shown_tray.store(false, Ordering::Relaxed);
                                #[cfg(target_os = "macos")]
                                hide_macos_overlay(&win);
                                #[cfg(not(target_os = "macos"))]
                                let _ = win.hide();
                            } else {
                                manual_hide_tray.store(false, Ordering::Relaxed);
                                overlay_shown_tray.store(true, Ordering::Relaxed);
                                #[cfg(target_os = "macos")]
                                configure_macos_overlay(&win, true);
                                #[cfg(not(target_os = "macos"))]
                                {
                                    let _ = win.show();
                                    let _ = win.set_focus();
                                }
                                if !has_positioned_tray.swap(true, Ordering::Relaxed) {
                                    position_window_bottom_right(&win);
                                }
                            }
                        }
                    }
                    "snap" => {
                        if let Some(win) = app.get_webview_window("main") {
                            position_window_bottom_right(&win);
                            has_positioned_tray.store(true, Ordering::Relaxed);
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app);

            start_background_watcher(app.handle().clone(), Arc::clone(&registry));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_sessions,
            set_panel_expanded,
            build_handoff_preview,
            transfer_handoff,
            list_handoffs,
            install_plugin
        ])
        .build(tauri::generate_context!())
        .expect("error while building Meld Tauri application")
        .run(move |app_handle, event| {
            if let tauri::RunEvent::Ready = event {
                #[cfg(target_os = "macos")]
                if let Some(window) = app_handle.get_webview_window("main") {
                    let (bid, name, is_self) = read_frontmost_macos_app();
                    let claude_active =
                        registry_ready.has_live_claude_code() || check_claude_cli_process();
                    let decision = classify_frontmost_app(
                        bid.as_deref(),
                        name.as_deref(),
                        is_self,
                        claude_active,
                    );
                    let show_now = decision == OverlayVisibilityDecision::Show;
                    configure_macos_overlay(&window, show_now);
                    if show_now {
                        position_window_bottom_right(&window);
                        has_positioned_ready.store(true, Ordering::Relaxed);
                    }
                    overlay_shown_ready.store(show_now, Ordering::Relaxed);
                    log_macos_overlay_state(&window);
                    eprintln!(
                        "[meld-macos] initial frontmost={:?}/{:?} -> show={}",
                        bid, name, show_now
                    );
                    start_foreground_app_watcher(
                        app_handle.clone(),
                        Arc::clone(&registry_ready),
                        Arc::clone(&manual_hide_ready),
                        Arc::clone(&overlay_shown_ready),
                        Arc::clone(&has_positioned_ready),
                    );
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{MeldStore, NewObservation};
    use crate::hygiene::{
        append_pitfalls_to_rules, build_handoff_packet, detect_doom_loop, scrub_secrets,
        ToolCallEvent,
    };
    use crate::models::{
        ChunkId, DensityLevel, HandoffRequest, HarnessKind, LoopKind, LoopRisk, TargetHarness,
    };
    use crate::watcher::{
        builtin_demo_sessions, parse_antigravity_transcript, parse_claude_code_transcript,
        AntigravityMeta,
    };

    fn unique_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "meld-rust-test-{label}-{}",
            crate::hygiene::generate_ulid()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_secret_scrubbing_all_patterns_and_idempotency() {
        let raw = "\
OPENAI_KEY=sk-proj-TestFakeKey1234567890abcdef
ANTHROPIC_KEY=sk-ant-api03-FakeSecretToken9876543210
GOOGLE_KEY=AIzaSyFakeTestKey1234567890abcdef
GITHUB=ghp_FakeGitHubToken1234567890abcdef
AWS=AKIAIOSFODNN7EXAMPLE
AUTH=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c
BEARER_ONLY=Bearer supersecrettokenvalue123456
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEAtestfakekeymaterial
-----END RSA PRIVATE KEY-----
DB_PASSWORD=super_secret_pw_99
<private>do not leak this note</private>
";

        let res = scrub_secrets(raw);
        assert!(res.count >= 10, "expected >=10 masked secrets, got {}", res.count);
        assert!(!res.sanitized.contains("sk-proj-"));
        assert!(!res.sanitized.contains("sk-ant-"));
        assert!(!res.sanitized.contains("AIzaSy"));
        assert!(!res.sanitized.contains("ghp_"));
        assert!(!res.sanitized.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!res.sanitized.contains("eyJhbGci"));
        assert!(!res.sanitized.contains("supersecrettokenvalue123456"));
        assert!(!res.sanitized.contains("MIIEowIBAAKCAQEA"));
        assert!(!res.sanitized.contains("super_secret_pw_99"));
        assert!(!res.sanitized.contains("do not leak this note"));
        assert!(res.sanitized.contains("[REDACTED:PRIVATE]"));
        assert!(res.sanitized.contains("[REDACTED:PEM_KEY]"));

        // Must be idempotent (0 new hits on already scrubbed output)
        let second = scrub_secrets(&res.sanitized);
        assert_eq!(second.count, 0);
        assert_eq!(second.sanitized, res.sanitized);
    }

    #[test]
    fn test_antigravity_checkpoint_guard_and_token_math() {
        // Simulates real Antigravity auto-compaction:
        // Step 10: PLANNER_RESPONSE (420k prompt + 2k output)
        // Step 11: CHECKPOINT (529,322 pre-compaction summarization prompt — MUST NOT drive active context!)
        // Step 12: Post-compaction PLANNER_RESPONSE (34,500 input + 0 cache + 1,100 output = 35,600 active)
        let jsonl = r#"
{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-30T13:00:00Z","content":"Refactor SQLite FTS5 indexing"}
{"step_index":10,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-30T13:05:00Z","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":410000,"output_tokens":2000,"content":"Working on schema"}
{"step_index":11,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-30T13:06:00Z","input_tokens":1200,"cache_read_tokens":529322,"output_tokens":4500,"content":"Auto-compaction summary"}
{"step_index":12,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-30T13:07:00Z","model":"gemini-4-neon-high","input_tokens":34500,"cache_read_tokens":0,"output_tokens":1100,"content":"Resumed cleanly after compaction"}
"#;

        let meta = AntigravityMeta {
            conversation_id: "conv-cp-test".into(),
            title: "Checkpoint Test".into(),
            workspace_path: "/tmp/ws".into(),
            transcript_path: "/tmp/transcript.jsonl".into(),
            is_live: true,
            last_activity_at: 0,
        };

        let entry = parse_antigravity_transcript(jsonl, &meta);
        assert_eq!(entry.snapshot.active_input_tokens, 34_500);
        assert_eq!(entry.snapshot.active_output_tokens, 1_100);
        assert_eq!(entry.snapshot.active_total_tokens, 35_600);
        assert!(!entry.snapshot.just_compacted);

        // Cumulative MUST include all steps (including CHECKPOINT overhead)
        assert_eq!(entry.snapshot.cumulative_input_tokens, 10_000 + 1_200 + 34_500);
        assert_eq!(entry.snapshot.cumulative_cache_read_tokens, 410_000 + 529_322);
        assert_eq!(entry.snapshot.cumulative_output_tokens, 2_000 + 4_500 + 1_100);

        // Now test when CHECKPOINT is the latest step -> active context stays at step 10, just_compacted = true!
        let jsonl_just_compacted = r#"
{"step_index":10,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-30T13:05:00Z","model":"gemini-4-neon-high","input_tokens":10000,"cache_read_tokens":410000,"output_tokens":2000}
{"step_index":11,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-30T13:06:00Z","input_tokens":1200,"cache_read_tokens":529322,"output_tokens":4500}
"#;
        let entry2 = parse_antigravity_transcript(jsonl_just_compacted, &meta);
        assert!(entry2.snapshot.just_compacted);
        assert_eq!(entry2.snapshot.active_input_tokens, 420_000);
        assert_ne!(entry2.snapshot.active_input_tokens, 530_522);
    }

    #[test]
    fn test_claude_code_lww_dedup_and_compact_boundary() {
        // Streaming duplicate msg_01:req_01 (first chunk output=4, final chunk output=842)
        // Sidechain turn (must NOT affect active context, DOES count in cumulative)
        // compact_boundary resets active window
        // Post-compact turn becomes active context
        let jsonl = r#"
{"type":"user","uuid":"u1","sessionId":"cc-1","cwd":"/Users/test/my-hyphen-app","gitBranch":"feat/lww","timestamp":"2026-12-30T12:00:00Z","isSidechain":false,"message":{"role":"user","content":"Fix streaming dedup"}}
{"type":"assistant","uuid":"a1","sessionId":"cc-1","requestId":"req_01","timestamp":"2026-12-30T12:00:05Z","isSidechain":false,"isApiErrorMessage":false,"message":{"id":"msg_01","role":"assistant","model":"claude-sonnet-4-6","stop_reason":null,"content":[{"type":"text","text":"Thinking..."}],"usage":{"input_tokens":120,"cache_creation_input_tokens":4000,"cache_read_input_tokens":60000,"output_tokens":4}}}
{"type":"assistant","uuid":"a2","sessionId":"cc-1","requestId":"req_01","timestamp":"2026-12-30T12:00:08Z","isSidechain":false,"isApiErrorMessage":false,"message":{"id":"msg_01","role":"assistant","model":"claude-sonnet-4-6","stop_reason":"end_turn","content":[{"type":"text","text":"Done streaming"}],"usage":{"input_tokens":120,"cache_creation_input_tokens":4000,"cache_read_input_tokens":60000,"output_tokens":842}}}
{"type":"assistant","uuid":"a3","sessionId":"cc-1","requestId":"req_err","timestamp":"2026-12-30T12:00:09Z","isSidechain":false,"isApiErrorMessage":true,"message":{"id":"msg_err","role":"assistant","model":"claude-sonnet-4-6","stop_reason":"end_turn","usage":{"input_tokens":99999,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}
{"type":"assistant","uuid":"a4","sessionId":"cc-1","requestId":"req_side","timestamp":"2026-12-30T12:00:10Z","isSidechain":true,"isApiErrorMessage":false,"message":{"id":"msg_side","role":"assistant","model":"claude-sonnet-4-6","stop_reason":"end_turn","usage":{"input_tokens":500,"cache_creation_input_tokens":0,"cache_read_input_tokens":1000,"output_tokens":50}}}
{"type":"system","subtype":"compact_boundary","uuid":"s1","sessionId":"cc-1","timestamp":"2026-12-30T12:01:00Z"}
{"type":"assistant","uuid":"a5","sessionId":"cc-1","requestId":"req_02","timestamp":"2026-12-30T12:01:05Z","isSidechain":false,"isApiErrorMessage":false,"message":{"id":"msg_02","role":"assistant","model":"claude-sonnet-4-6","stop_reason":"end_turn","content":[{"type":"text","text":"Post compact"}],"usage":{"input_tokens":300,"cache_creation_input_tokens":12000,"cache_read_input_tokens":0,"output_tokens":400}}}
"#;

        let entry = parse_claude_code_transcript(jsonl, "fallback", "/tmp/cc.jsonl")
            .expect("should parse Claude Code JSONL");

        // Workspace path comes verbatim from JSONL cwd (hyphen-safe!)
        assert_eq!(entry.snapshot.workspace_path, "/Users/test/my-hyphen-app");
        assert_eq!(entry.snapshot.git_branch, "feat/lww");

        // Active context reflects ONLY post-compact main-chain turn (msg_02)
        assert_eq!(entry.snapshot.active_input_tokens, 300 + 12_000);
        assert_eq!(entry.snapshot.active_output_tokens, 400);
        assert_eq!(entry.snapshot.active_total_tokens, 12_700);
        assert!(!entry.snapshot.just_compacted);

        // Cumulative reflects LWW deduped turns (msg_01 final output=842 NOT 4+842, plus sidechain, plus msg_02; excludes isApiErrorMessage!)
        assert_eq!(entry.snapshot.cumulative_input_tokens, 120 + 500 + 300);
        assert_eq!(entry.snapshot.cumulative_cache_create_tokens, 4000 + 12000);
        assert_eq!(entry.snapshot.cumulative_cache_read_tokens, 60000 + 1000);
        assert_eq!(entry.snapshot.cumulative_output_tokens, 842 + 50 + 400);
    }

    #[test]
    fn test_doom_loop_all_four_signals() {
        // 1. Exact repeat (>=3)
        let exact: Vec<ToolCallEvent> = (0..3)
            .map(|_| ToolCallEvent {
                name: "run_command".into(),
                args_norm: "npm test".into(),
                file_path: None,
                is_read: false,
                is_edit: false,
                is_error: true,
                error_text: Some("boom".into()),
            })
            .collect();
        let sig1 = detect_doom_loop(&exact);
        assert_eq!(sig1.risk, LoopRisk::Critical);
        assert_eq!(sig1.kind, Some(LoopKind::ExactRepeat));
        assert_eq!(sig1.count, 3);

        // 2. Alternating A -> B -> A -> B -> A -> B cycle (>=3)
        let mut alt = Vec::new();
        for _ in 0..3 {
            alt.push(ToolCallEvent {
                name: "Edit".into(),
                args_norm: "src/db.rs".into(),
                file_path: Some("src/db.rs".into()),
                is_read: false,
                is_edit: true,
                is_error: false,
                error_text: None,
            });
            alt.push(ToolCallEvent {
                name: "Bash".into(),
                args_norm: "cargo test".into(),
                file_path: None,
                is_read: false,
                is_edit: false,
                is_error: true,
                error_text: Some("compile failed".into()),
            });
        }
        let sig2 = detect_doom_loop(&alt);
        assert_eq!(sig2.risk, LoopRisk::Critical);
        assert_eq!(sig2.kind, Some(LoopKind::AlternatingCycle));
        assert_eq!(sig2.count, 3);

        // 3. Read thrash (>=4 reads of same file with 0 edits)
        let thrash: Vec<ToolCallEvent> = (0..4)
            .map(|i| ToolCallEvent {
                name: "read_file".into(),
                args_norm: format!("src/watcher.rs:{i}"),
                file_path: Some("src/watcher.rs".into()),
                is_read: true,
                is_edit: false,
                is_error: false,
                error_text: None,
            })
            .collect();
        let sig3 = detect_doom_loop(&thrash);
        assert_eq!(sig3.risk, LoopRisk::Warn);
        assert_eq!(sig3.kind, Some(LoopKind::ReadThrash));
        assert_eq!(sig3.count, 4);

        // 4. Stderr Jaccard similarity > 0.8 across 3 consecutive errors
        let stagnation = vec![
            ToolCallEvent {
                name: "Bash".into(),
                args_norm: "cmd1".into(),
                file_path: None,
                is_read: false,
                is_edit: false,
                is_error: true,
                error_text: Some(
                    "Error SQLITE_BUSY database is locked while updating observations_fts table at line 101"
                        .into(),
                ),
            },
            ToolCallEvent {
                name: "Bash".into(),
                args_norm: "cmd2".into(),
                file_path: None,
                is_read: false,
                is_edit: false,
                is_error: true,
                error_text: Some(
                    "Error SQLITE_BUSY database is locked while updating observations_fts table at line 204"
                        .into(),
                ),
            },
            ToolCallEvent {
                name: "Bash".into(),
                args_norm: "cmd3".into(),
                file_path: None,
                is_read: false,
                is_edit: false,
                is_error: true,
                error_text: Some(
                    "Error SQLITE_BUSY database is locked while updating observations_fts table at line 309"
                        .into(),
                ),
            },
        ];
        let sig4 = detect_doom_loop(&stagnation);
        assert_eq!(sig4.risk, LoopRisk::Critical);
        assert_eq!(sig4.kind, Some(LoopKind::StderrStagnation));
    }

    #[test]
    fn test_sqlite_wal_fts5_tombstone_and_handoff_roundtrip() {
        let tmp = unique_temp_dir("sqlite-wal");
        let db_file = tmp.join("meld.db");

        let store = MeldStore::open(Some(&db_file)).expect("open WAL store");
        assert_eq!(store.journal_mode().unwrap().to_lowercase(), "wal");

        let demos = builtin_demo_sessions();
        let bloated = &demos[0];
        store
            .upsert_session(&bloated.snapshot, 4096, Some(12345))
            .expect("upsert session");

        let req = HandoffRequest {
            session_id: bloated.snapshot.id.clone(),
            kept_chunks: vec![
                ChunkId::Goal,
                ChunkId::Files,
                ChunkId::Decisions,
                ChunkId::Pitfalls,
                ChunkId::Secrets,
            ],
            density: DensityLevel::Minimal,
            target_harness: TargetHarness::Antigravity,
            save_pitfalls_to_rules: true,
        };
        let packet = build_handoff_packet(&bloated.snapshot, &bloated.details, &req);
        assert!(packet.reduction_pct > 90.0, "expected >90% compression at minimal density, got {}", packet.reduction_pct);
        assert!(packet.rendered_md.contains("## 1. Goal"));
        assert!(packet.rendered_md.contains("## 5. Ruled-Out Approaches / Dead Ends"));
        assert!(packet.rendered_md.contains("## 7. Exact Files & Verify Command"));

        store.save_handoff(&packet).expect("save handoff");
        let list = store
            .list_handoffs(Some(&bloated.snapshot.workspace_path), 10)
            .expect("list handoffs");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, packet.id);

        let loaded = store.get_handoff(&packet.id).unwrap().expect("get handoff");
        assert_eq!(loaded.goal, packet.goal);

        // Save observation containing a fake secret -> must be scrubbed before FTS5 indexing!
        let obs_id = store
            .save_observation(
                &NewObservation {
                    session_id: Some(&bloated.snapshot.id),
                    workspace_path: "/tmp/ws-test",
                    harness: HarnessKind::Antigravity,
                    kind: "decision",
                    title: "Use WAL mode for SQLite",
                    narrative: "Avoid sk-proj-FakeTestSecretKey1234567890 in logs; use WAL mode.",
                    facts: &["WAL enables concurrent MCP reads".into()],
                    files: &["src-tauri/src/db.rs".into()],
                    verify_cmd: Some("cargo test"),
                    raw_ref: Some("fixture:ag-bloated:byte:0-512"),
                    superseded_by: None,
                },
                false,
            )
            .expect("save observation");

        let hits = store
            .search_observations("WAL SQLite", Some("/tmp/ws-test"), 10)
            .expect("fts5 search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, obs_id);
        assert!(!hits[0].narrative.contains("sk-proj-"));
        assert!(hits[0].narrative.contains("[REDACTED:OPENAI_KEY]"));

        // Soft-delete tombstone must NOT be revived by re-saving with force=false
        store.soft_delete_observation(obs_id).unwrap();
        let after_del = store
            .search_observations("WAL SQLite", Some("/tmp/ws-test"), 10)
            .unwrap();
        assert!(after_del.is_empty());

        let revived_id = store
            .save_observation(
                &NewObservation {
                    session_id: Some(&bloated.snapshot.id),
                    workspace_path: "/tmp/ws-test",
                    harness: HarnessKind::Antigravity,
                    kind: "decision",
                    title: "Use WAL mode for SQLite",
                    narrative: "Avoid sk-proj-FakeTestSecretKey1234567890 in logs; use WAL mode.",
                    facts: &["WAL enables concurrent MCP reads".into()],
                    files: &["src-tauri/src/db.rs".into()],
                    verify_cmd: Some("cargo test"),
                    raw_ref: None,
                    superseded_by: None,
                },
                false,
            )
            .unwrap();
        assert_eq!(revived_id, obs_id);
        assert!(
            store
                .search_observations("WAL SQLite", Some("/tmp/ws-test"), 10)
                .unwrap()
                .is_empty(),
            "Tombstone MUST NOT be revived when force=false"
        );

        // Safe GEMINI.md rules appender + deduplication
        let (rules_path, count1) = append_pitfalls_to_rules(
            &tmp,
            TargetHarness::Antigravity,
            &[
                "Do not read CHECKPOINT tokens as active context".into(),
                "Never commit sk-proj-FakeSecret1234567890abcdef".into(),
            ],
        )
        .expect("append pitfalls");
        assert_eq!(count1, 2);
        let rules_text = fs::read_to_string(&rules_path).unwrap();
        assert!(rules_text.contains("<!-- MELD:PITFALLS -->"));
        assert!(!rules_text.contains("sk-proj-"));

        // Appending same pitfalls again adds 0 duplicates
        let (_, count2) = append_pitfalls_to_rules(
            &tmp,
            TargetHarness::Antigravity,
            &["Do not read CHECKPOINT tokens as active context".into()],
        )
        .unwrap();
        assert_eq!(count2, 0);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_antigravity_summaries_db_readonly_filter_and_project_fallback() {
        let tmp_home = unique_temp_dir("ag-home");
        let ag_dir = tmp_home.join(".gemini").join("antigravity");
        let projects_dir = tmp_home.join(".gemini").join("config").join("projects");
        fs::create_dir_all(&ag_dir).unwrap();
        fs::create_dir_all(&projects_dir).unwrap();

        // Create mock conversation_summaries.db matching Antigravity's real schema
        let db_path = ag_dir.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                step_count INTEGER,
                last_modified_time DATETIME,
                last_user_input_time DATETIME,
                workspace_uris TEXT,
                status TEXT,
                project_id TEXT,
                agent_name TEXT,
                parent_conversation_id TEXT,
                nesting_depth INTEGER,
                not_fully_idle NUMERIC,
                killed NUMERIC,
                app_data_dir TEXT
            );
            INSERT INTO conversation_summaries VALUES
              ('sub-1', 'Subagent Worker', 50, '2026-12-30 13:20:00+00:00', '0001-01-01 00:00:00+00:00', '["file:///tmp/sub"]', 'CASCADE_RUN_STATUS_RUNNING', '', 'worker', 'main-run', 1, 1, 0, 'antigravity'),
              ('killed-1', 'Killed Chat', 20, '2026-12-30 13:19:00+00:00', '2026-12-30 13:19:00+00:00', '["file:///tmp/killed"]', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', 0, 1, 1, 'antigravity'),
              ('main-idle', 'Idle Primary', 10, '2026-12-30 13:18:00+00:00', '2026-12-30 13:18:00+00:00', '["file:///Users/test/My%20App"]', 'CASCADE_RUN_STATUS_IDLE', 'outside-of-project', '', '', 0, 0, 0, 'antigravity'),
              ('main-run', 'Running Primary', 30, '2026-12-30 13:15:00+00:00', '2026-12-30 13:15:00+00:00', '', 'CASCADE_RUN_STATUS_RUNNING', 'proj-123', '', '', 0, 1, 0, 'antigravity');
            "#,
        )
        .unwrap();
        drop(conn);

        // Project fallback JSON for main-run (gitFolder.folderUri variant)
        fs::write(
            projects_dir.join("proj-123.json"),
            r#"{"id":"proj-123","name":"demo","projectResources":{"resources":[{"gitFolder":{"folderUri":"file:///Users/test/antiApp"}}]}}"#,
        )
        .unwrap();

        // Transcripts for all 4 rows
        for (id, tok) in [
            ("sub-1", 99_000),
            ("killed-1", 88_000),
            ("main-idle", 22_000),
            ("main-run", 61_500),
        ] {
            let log_dir = ag_dir
                .join("brain")
                .join(id)
                .join(".system_generated")
                .join("logs");
            fs::create_dir_all(&log_dir).unwrap();
            let line = format!(
                r#"{{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-30T13:15:00Z","model":"gemini-4-neon-high","input_tokens":{tok},"cache_read_tokens":0,"output_tokens":500}}"#
            );
            fs::write(log_dir.join("transcript.jsonl"), line).unwrap();
        }

        let found = crate::watcher::scan_antigravity_sessions(&tmp_home);
        assert_eq!(found.len(), 2, "must exclude nesting_depth=1 and killed=1");
        assert_eq!(found[0].snapshot.native_session_id, "main-run");
        assert!(found[0].snapshot.is_live);
        assert_eq!(found[0].snapshot.workspace_path, "/Users/test/antiApp");
        assert_eq!(found[0].snapshot.active_total_tokens, 62_000);

        assert_eq!(found[1].snapshot.native_session_id, "main-idle");
        assert!(!found[1].snapshot.is_live);
        assert_eq!(found[1].snapshot.workspace_path, "/Users/test/My App");

        // Claude Code absent on tmp_home must gracefully return empty Vec
        let cc_found = crate::watcher::scan_claude_code_sessions(&tmp_home);
        assert!(cc_found.is_empty());

        let _ = fs::remove_dir_all(&tmp_home);
    }

    #[test]
    fn test_ipc_camel_case_serialization_contract() {
        let demos = builtin_demo_sessions();
        assert_eq!(demos.len(), 3);
        assert_eq!(demos[0].snapshot.id, "fixture:ag-bloated");
        assert_eq!(demos[0].snapshot.active_total_tokens, 72_410);
        assert_eq!(demos[1].snapshot.id, "fixture:cc-bloated");
        assert_eq!(demos[1].snapshot.active_total_tokens, 68_920);
        assert_eq!(demos[2].snapshot.id, "fixture:ag-healthy");
        assert_eq!(demos[2].snapshot.active_total_tokens, 18_400);

        let snap_json = serde_json::to_value(&demos[0].snapshot).unwrap();
        for key in [
            "id",
            "harness",
            "nativeSessionId",
            "title",
            "workspacePath",
            "gitBranch",
            "model",
            "transcriptPath",
            "activeInputTokens",
            "activeOutputTokens",
            "activeTotalTokens",
            "contextWindowSize",
            "usableWindowSize",
            "cumulativeInputTokens",
            "cumulativeCacheCreateTokens",
            "cumulativeCacheReadTokens",
            "cumulativeOutputTokens",
            "cumulativeTotalTokens",
            "cacheHitRatio",
            "estCostUsd",
            "logNoiseTokens",
            "logNoisePct",
            "secretsDetected",
            "secretTypes",
            "justCompacted",
            "loopSignal",
            "chunks",
            "isLive",
            "lastActivityAt",
        ] {
            assert!(
                snap_json.get(key).is_some(),
                "SessionSnapshot JSON missing expected camelCase key `{key}`"
            );
        }

        let install_res = PluginInstallResult {
            antigravity_plugin_dir: "/tmp/meld".into(),
            antigravity_installed: true,
            claude_code_detected: false,
            claude_code_command: "claude mcp add meld".into(),
            db_path: "/tmp/meld.db".into(),
        };
        let res_json = serde_json::to_value(&install_res).unwrap();
        for key in [
            "antigravityPluginDir",
            "antigravityInstalled",
            "claudeCodeDetected",
            "claudeCodeCommand",
            "dbPath",
        ] {
            assert!(
                res_json.get(key).is_some(),
                "PluginInstallResult JSON missing camelCase key `{key}`"
            );
        }
    }

    #[test]
    fn test_real_antigravity_transcript_hygiene_all_five_fixes() {
        let tmp_ws = unique_temp_dir("ag-hygiene-ws");
        fs::create_dir_all(tmp_ws.join("src")).unwrap();
        fs::create_dir_all(tmp_ws.join("src-tauri/src")).unwrap();
        fs::write(tmp_ws.join("src/App.tsx"), "export default function App() {}").unwrap();
        fs::write(tmp_ws.join("src-tauri/src/lib.rs"), "pub fn run() {}").unwrap();

        let ws_str = tmp_ws.to_string_lossy().to_string();
        let app_quoted = serde_json::to_string(&format!("\"{ws_str}/src/App.tsx\"")).unwrap();
        let lib_quoted =
            serde_json::to_string(&format!("\"{ws_str}/src-tauri/src/lib.rs\"")).unwrap();
        let brain_quoted = serde_json::to_string(
            "\"/Users/test/.gemini/antigravity/brain/abc/.system_generated/steps/10/output.txt\"",
        )
        .unwrap();
        let sandbox_quoted = serde_json::to_string(
            "\"/Users/test/.gemini/antigravity/brain/abc/browser_sandbox/screenshots/step_30.png\"",
        )
        .unwrap();
        let verify_cmd_quoted = serde_json::to_string(
            "\"export PATH=\\\"$HOME/.cargo/bin:$PATH\\\" && cd src-tauri && cargo test\"",
        )
        .unwrap();
        let dev_cmd_quoted = serde_json::to_string(
            "\"export PATH=\\\"$HOME/.cargo/bin:$PATH\\\" && npm run tauri:dev\"",
        )
        .unwrap();

        let jsonl = format!(
            concat!(
                r#"{{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-30T14:00:00Z","content":"<USER_REQUEST>\nBuild clean cross-harness handoff packets in Meld\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-30T19:30:00+05:30.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>"}}"#,
                "\n",
                r#"{{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-30T14:00:05Z","model":"gemini-4-neon-xhigh","input_tokens":12000,"cache_read_tokens":45000,"output_tokens":420,"content":"Inspecting workspace and running checks.\nDecision: Filter artifact paths and unwrap USER_REQUEST envelopes.\nRuled-out: Treating ERROR_MESSAGE API retries as coding pitfalls.","tool_calls":[{{"name":"read_file","args":{{"Path":{brain}}}}},{{"name":"read_file","args":{{"Path":{sandbox}}}}},{{"name":"read_file","args":{{"Path":{app}}}}},{{"name":"edit_file","args":{{"Path":{lib}}}}},{{"name":"run_command","args":{{"CommandLine":{vcmd}}}}},{{"name":"run_command","args":{{"CommandLine":{dcmd}}}}}]}}"#,
                "\n",
                r#"{{"step_index":2,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-30T14:00:06Z","content":"Created At: 2026-12-30T19:30:06+05:30\nCompleted At: 2026-12-30T19:30:06+05:30\nShowing lines 1-10 of 10"}}"#,
                "\n",
                r#"{{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-30T14:00:06Z","content":"Created At: 2026-12-30T19:30:06+05:30\nCompleted At: 2026-12-30T19:30:06+05:30\nShowing binary file"}}"#,
                "\n",
                r#"{{"step_index":4,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-30T14:00:06Z","content":"Created At: 2026-12-30T19:30:06+05:30\nCompleted At: 2026-12-30T19:30:06+05:30\nShowing lines 1-1 of 1"}}"#,
                "\n",
                r#"{{"step_index":5,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"2026-12-30T14:00:07Z","content":"Created At: 2026-12-30T19:30:07+05:30\nCompleted At: 2026-12-30T19:30:07+05:30\nMade 1 replacement"}}"#,
                "\n",
                r#"{{"step_index":6,"source":"MODEL","type":"GENERIC","status":"DONE","exit_code":0,"created_at":"2026-12-30T14:00:10Z","content":"Created At: 2026-12-30T19:30:10+05:30\nCompleted At: 2026-12-30T19:30:11+05:30\nCommand exited with code 0.\n\nCommand output:\ntest result: ok. 7 passed"}}"#,
                "\n",
                r#"{{"step_index":7,"source":"MODEL","type":"GENERIC","status":"DONE","exit_code":0,"created_at":"2026-12-30T14:00:15Z","content":"Created At: 2026-12-30T19:30:15+05:30\nCompleted At: 2026-12-30T19:30:16+05:30\nCommand exited with code 0.\n\nCommand output:\nVITE ready"}}"#,
                "\n",
                r#"{{"step_index":8,"source":"SYSTEM","type":"ERROR_MESSAGE","status":"ERROR","created_at":"2026-12-30T14:00:20Z","error":"API error (attempt 1): stream reading error: read tcp 192.168.1.18:57902->172.217.114.4:443: read: connection reset by peer"}}"#,
                "\n",
                r#"{{"step_index":9,"source":"MODEL","type":"GENERIC","status":"ERROR","created_at":"2026-12-30T14:00:25Z","error":"You've reached the Figma MCP tool call limit on the Starter plan. Upgrade your plan for more tool calls"}}"#,
                "\n",
                r#"{{"step_index":10,"source":"MODEL","type":"GENERIC","status":"ERROR","created_at":"2026-12-30T14:00:26Z","error":"calling \"tools/call\": rejected by transport: Post \"https://mcp.canva.com/mcp\": the MCP server has no sign-in on the server"}}"#,
            ),
            brain = brain_quoted,
            sandbox = sandbox_quoted,
            app = app_quoted,
            lib = lib_quoted,
            vcmd = verify_cmd_quoted,
            dcmd = dev_cmd_quoted,
        );

        let meta = AntigravityMeta {
            conversation_id: "conv-hygiene".into(),
            title: "Fallback Title".into(),
            workspace_path: ws_str.clone(),
            transcript_path: "/tmp/transcript.jsonl".into(),
            is_live: true,
            last_activity_at: 0,
        };

        let entry = parse_antigravity_transcript(&jsonl, &meta);
        let req = HandoffRequest {
            session_id: entry.snapshot.id.clone(),
            kept_chunks: vec![
                ChunkId::Goal,
                ChunkId::Files,
                ChunkId::Decisions,
                ChunkId::Pitfalls,
                ChunkId::Secrets,
            ],
            density: DensityLevel::Full,
            target_harness: TargetHarness::Antigravity,
            save_pitfalls_to_rules: true,
        };
        let packet = build_handoff_packet(&entry.snapshot, &entry.details, &req);

        // 1. Goal unwrapped (no <USER_REQUEST> or <ADDITIONAL_METADATA>)
        assert_eq!(packet.goal, "Build clean cross-harness handoff packets in Meld");
        assert!(!packet.rendered_md.contains("<USER_REQUEST>"));
        assert!(!packet.rendered_md.contains("<ADDITIONAL_METADATA>"));

        // 2. Completed + Proof uses real passed command, NEVER "Created At:"
        assert!(
            packet.done_with_proof.iter().all(|d| !d.contains("Created At:")),
            "done_with_proof must never contain Created At timestamps: {:?}",
            packet.done_with_proof
        );
        assert!(
            packet
                .done_with_proof
                .iter()
                .any(|d| d.contains("cargo test")),
            "expected passed cargo test command in done_with_proof: {:?}",
            packet.done_with_proof
        );

        // 3. Pitfalls exclude transient API/network/Figma/Canva errors, keep real dead end
        assert!(
            packet
                .ruled_out
                .iter()
                .any(|p| p.contains("ERROR_MESSAGE")),
            "expected real Ruled-out entry: {:?}",
            packet.ruled_out
        );
        for bad in ["connection reset", "Figma MCP", "mcp.canva.com", "API error"] {
            assert!(
                !packet.rendered_md.contains(bad),
                "handoff must not contain transient infra error `{bad}`"
            );
        }

        // Also verify append_pitfalls_to_rules blocks transient infra errors
        let (_, added) = append_pitfalls_to_rules(
            &tmp_ws,
            TargetHarness::Antigravity,
            &[
                "Failed: API error (attempt 1): read: connection reset by peer".into(),
                "Failed: You've reached the Figma MCP tool call limit on the Starter plan".into(),
                "Do not read active tokens from CHECKPOINT records".into(),
            ],
        )
        .unwrap();
        assert_eq!(added, 1);
        let gemini_md = fs::read_to_string(tmp_ws.join("GEMINI.md")).unwrap();
        assert!(!gemini_md.contains("connection reset"));
        assert!(!gemini_md.contains("Figma MCP"));
        assert!(gemini_md.contains("Do not read active tokens from CHECKPOINT records"));

        // 4. Exact Files: only real workspace files, relative, unquoted, edited first
        assert_eq!(
            packet.files,
            vec!["src-tauri/src/lib.rs".to_string(), "src/App.tsx".to_string()]
        );
        for f in &packet.files {
            assert!(!f.contains('"'));
            assert!(!f.contains(".system_generated"));
            assert!(!f.contains("browser_sandbox"));
        }

        // 5. Verify command unquoted & prefers real verification command over tauri:dev
        assert_eq!(
            packet.verify_cmd,
            "export PATH=\"$HOME/.cargo/bin:$PATH\" && cd src-tauri && cargo test"
        );
        assert!(!packet.verify_cmd.starts_with('"'));
        assert!(!packet.verify_cmd.contains("tauri:dev"));

        let _ = fs::remove_dir_all(&tmp_ws);
    }

    #[test]
    fn test_frontmost_app_overlay_visibility_rules() {
        // Antigravity app & IDE always show
        assert_eq!(
            classify_frontmost_app(Some("com.google.antigravity"), Some("Antigravity"), false, false),
            OverlayVisibilityDecision::Show
        );
        assert_eq!(
            classify_frontmost_app(Some("com.google.antigravity-ide"), Some("Antigravity IDE"), false, false),
            OverlayVisibilityDecision::Show
        );

        // Claude desktop always shows
        assert_eq!(
            classify_frontmost_app(Some("com.anthropic.claudefordesktop"), Some("Claude"), false, false),
            OverlayVisibilityDecision::Show
        );

        // Terminal & VS Code show ONLY when Claude Code is active
        assert_eq!(
            classify_frontmost_app(Some("com.apple.Terminal"), Some("Terminal"), false, true),
            OverlayVisibilityDecision::Show
        );
        assert_eq!(
            classify_frontmost_app(Some("com.apple.Terminal"), Some("Terminal"), false, false),
            OverlayVisibilityDecision::Hide
        );
        assert_eq!(
            classify_frontmost_app(Some("com.googlecode.iterm2"), Some("iTerm2"), false, true),
            OverlayVisibilityDecision::Show
        );
        assert_eq!(
            classify_frontmost_app(Some("com.microsoft.VSCode"), Some("Code"), false, false),
            OverlayVisibilityDecision::Hide
        );
        assert_eq!(
            classify_frontmost_app(Some("com.microsoft.VSCode"), Some("Code"), false, true),
            OverlayVisibilityDecision::Show
        );

        // Unrelated apps hide Meld
        assert_eq!(
            classify_frontmost_app(Some("com.google.Chrome"), Some("Google Chrome"), false, true),
            OverlayVisibilityDecision::Hide
        );
        assert_eq!(
            classify_frontmost_app(Some("com.apple.finder"), Some("Finder"), false, true),
            OverlayVisibilityDecision::Hide
        );
        assert_eq!(
            classify_frontmost_app(Some("com.tinyspeck.slackmacgap"), Some("Slack"), false, false),
            OverlayVisibilityDecision::Hide
        );

        // Context Bridge (and legacy Meld) itself keeps current visibility (never flickers when clicked)
        assert_eq!(
            classify_frontmost_app(
                Some("com.contextbridge.overlay"),
                Some("Context Bridge"),
                true,
                false
            ),
            OverlayVisibilityDecision::KeepCurrent
        );
        assert_eq!(
            classify_frontmost_app(
                Some("com.contextbridge.overlay"),
                Some("Context Bridge"),
                false,
                false
            ),
            OverlayVisibilityDecision::KeepCurrent
        );
        assert_eq!(
            classify_frontmost_app(Some("com.meld.overlay"), Some("Meld"), false, false),
            OverlayVisibilityDecision::KeepCurrent
        );
    }
}
