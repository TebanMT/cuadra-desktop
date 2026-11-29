mod boot_guard;
mod commands;
mod secure_storage;
mod sidecar;

use std::sync::Arc;
use std::path::PathBuf;

use tauri::{AppHandle, Listener, Manager, RunEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub struct AppState {
    pub sidecar: Arc<sidecar::SidecarManager>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    // Boot guard (ver boot_guard.rs): sólo actúa si hay una versión recién
    // instalada a prueba. Un arranque normal no cuenta nada ni toca nada.
    let current_version = env!("CARGO_PKG_VERSION");
    let guard_dir = boot_guard::app_dir().ok();
    let decision = guard_dir
        .as_deref()
        .map(|dir| boot_guard::decide_boot(dir, current_version))
        .unwrap_or(boot_guard::BootDecision::Normal);
    log::info!("boot_guard: v{current_version} → {decision:?}");

    let sidecar_manager = Arc::new(sidecar::SidecarManager::new());
    let sidecar_for_event = sidecar_manager.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            sidecar: sidecar_manager.clone(),
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            match (decision, guard_dir) {
                (boot_guard::BootDecision::Rollback(pending), Some(dir)) => {
                    // La versión nueva no se confirmó en varios arranques: NO
                    // se levanta el sidecar (no debe tocar la base que se va
                    // a restaurar). Se avisa y se regresa a la anterior.
                    std::thread::spawn(move || run_rollback(&handle, &dir, &pending));
                    return Ok(());
                }
                (boot_guard::BootDecision::Probation(_), Some(dir)) => {
                    arm_probation(&handle, dir);
                }
                _ => {}
            }
            let sm = sidecar_manager.clone();
            tauri::async_runtime::spawn(async move {
                sm.start(handle).await;
            });
            Ok(())
        })
        .on_window_event(move |window, event| {
            // Window-X click → graceful shutdown of the sidecar so it
            // releases port 9090 before the next launch. Only la main
            // dispara este shutdown: la kiosk vive en su propia
            // WebviewWindow y cerrarla NO debe matar al sidecar (la
            // recepción sigue cobrando). Al cerrar la main, además,
            // arrastramos a la kiosk para no dejar proceso huérfano.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label() != "main" {
                    return;
                }
                if let Some(kiosk) = window.app_handle().get_webview_window("kiosk") {
                    let _ = kiosk.close();
                }
                let state: tauri::State<AppState> = window.state();
                let sm = state.sidecar.clone();
                tauri::async_runtime::block_on(async move {
                    sm.shutdown().await;
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_sidecar_url,
            commands::get_local_auth_token,
            commands::secure_storage_set,
            commands::secure_storage_get,
            commands::secure_storage_delete,
            commands::print_pdf,
            commands::save_file,
            commands::quit_app,
            commands::shutdown_sidecar,
            commands::read_auto_rollback_marker,
            commands::clear_auto_rollback_marker,
            commands::prefetch_rollback_installer,
            commands::prepare_update,
            commands::cancel_prepared_update,
            commands::get_skipped_update_version,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application");

    // RunEvent::Exit fires on Cmd+Q (macOS), Alt+F4, app menu Quit, and
    // any other "app is going down" signal that does NOT necessarily
    // route through window CloseRequested. Without this the sidecar
    // gets orphaned on Cmd+Q — reparented to launchd holding port 9090
    // until reboot — and the next launch can't bind. Belt+suspenders
    // with the parent-PID watcher in the Go sidecar (the watcher is the
    // safety net for crash/SIGKILL cases this handler can't catch).
    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            tauri::async_runtime::block_on(async {
                sidecar_for_event.shutdown().await;
            });
        }
    });
}

// Versión recién instalada a prueba: se confirma cuando el sidecar avisa
// que ya migró la base y escucha, y la app sigue viva unos segundos. Si el
// sidecar se rinde (sidecar_failed) mientras sigue a prueba, se regresa a
// la versión anterior sin esperar otro arranque.
fn arm_probation(app: &AppHandle, dir: PathBuf) {
    let confirm_dir = dir.clone();
    app.once("sidecar_ready", move |_| {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(
                boot_guard::CONFIRM_AFTER_READY_SECS,
            ))
            .await;
            boot_guard::confirm_update(&confirm_dir);
            log::info!("boot_guard: versión nueva confirmada");
        });
    });
    let handle = app.clone();
    app.once("sidecar_failed", move |_| {
        if let Some(pending) = boot_guard::pending_update(&dir) {
            std::thread::spawn(move || run_rollback(&handle, &dir, &pending));
        }
    });
}

// Avisa al operador (diálogo nativo: la ventana puede no tener nada que
// mostrar) y regresa a la versión anterior. Corre en un hilo propio porque
// el diálogo bloquea.
fn run_rollback(app: &AppHandle, dir: &std::path::Path, pending: &boot_guard::PendingUpdate) {
    let state: tauri::State<AppState> = app.state();
    let sm = state.sidecar.clone();
    tauri::async_runtime::block_on(async move { sm.shutdown().await });

    let can_launch = pending
        .installer
        .as_deref()
        .map(|p| std::path::Path::new(p).exists())
        .unwrap_or(false);
    let text = if can_launch {
        format!(
            "La versión nueva de Tinta ({}) no arrancó bien. Vamos a regresar a la versión {}, \
             que sí funcionaba. Tus datos quedan como estaban antes de actualizar.\n\n\
             Windows te va a pedir permiso: dale «Sí». Tarda un minuto y Tinta se vuelve a abrir sola.",
            pending.to, pending.from
        )
    } else {
        format!(
            "La versión nueva de Tinta ({}) no arrancó bien y no encontramos la copia de la versión {} \
             para regresar. Llama a soporte de Tinta.",
            pending.to, pending.from
        )
    };
    app.dialog()
        .message(text)
        .title("Tinta")
        .kind(if can_launch {
            MessageDialogKind::Warning
        } else {
            MessageDialogKind::Error
        })
        .blocking_show();

    match boot_guard::rollback_with(dir, pending, boot_guard::launch_installer) {
        // El instalador de la versión anterior ya corre: salir para soltar
        // los archivos que va a reemplazar.
        boot_guard::RollbackOutcome::Launched => std::process::exit(0),
        // Windows no lo lanzó (le dieron «No» al permiso). Cerrar en vez de
        // reiniciar: reiniciar volvería a preguntar en bucle. Al volver a
        // abrir Tinta se reintenta.
        boot_guard::RollbackOutcome::LaunchFailed => std::process::exit(0),
        boot_guard::RollbackOutcome::NoInstaller => {
            log::error!("boot_guard: vuelta atrás sin instalador; se reinicia la app");
            app.restart();
        }
    }
}
