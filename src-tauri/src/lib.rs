mod boot_guard;
mod commands;
mod secure_storage;
mod sidecar;
mod update_guard;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tauri::{Manager, RunEvent};

pub struct AppState {
    pub sidecar: Arc<sidecar::SidecarManager>,
    pub guard: Arc<update_guard::UpdateGuard>,
}

// Candado de instancia única (ver boot_guard::acquire_instance_lock). Vive
// lo que vive el proceso; el sistema lo suelta al terminar.
static INSTANCE_LOCK: OnceLock<std::fs::File> = OnceLock::new();
// El reinicio propio (relaunch tras un error de instalación) arranca el
// proceso nuevo antes de que el viejo suelte el candado: se espera un poco.
const INSTANCE_LOCK_WAIT: Duration = Duration::from_secs(15);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::init();

    // Una sola Tinta a la vez: dos procesos se matan el sidecar entre sí y,
    // recién actualizado, eso parecería una versión rota.
    match boot_guard::app_dir().and_then(|dir| boot_guard::acquire_instance_lock(&dir, INSTANCE_LOCK_WAIT)) {
        Ok(lock) => {
            let _ = INSTANCE_LOCK.set(lock);
        }
        Err(boot_guard::Error::InstanceLocked) => {
            log::warn!("Tinta ya está abierta; se cierra esta instancia");
            return;
        }
        // Sin candado (permisos, disco): mejor arrancar que dejar al gym sin
        // sistema.
        Err(e) => log::warn!("no se pudo tomar el candado de instancia única: {e}"),
    }

    let sidecar_manager = Arc::new(sidecar::SidecarManager::new());
    let sidecar_for_event = sidecar_manager.clone();
    let guard = Arc::new(update_guard::UpdateGuard::new());

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState {
            sidecar: sidecar_manager.clone(),
            guard: guard.clone(),
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            // Boot guard: sólo actúa si hay una versión recién instalada a
            // prueba. Si hay que regresar a la anterior, el sidecar NO se
            // levanta (no debe tocar la base que se va a restaurar).
            if !update_guard::on_boot(&handle, &guard) {
                return Ok(());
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
            commands::prepare_update_files,
            commands::apply_update,
            commands::update_guard_state,
            commands::report_app_healthy,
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
