use crate::boot_guard;
use crate::secure_storage;
use crate::sidecar;
use crate::update_guard;
use crate::AppState;
use tauri::{AppHandle, Manager, State};

#[tauri::command]
pub async fn get_sidecar_url(state: State<'_, AppState>) -> Result<String, String> {
    state
        .sidecar
        .url()
        .await
        .ok_or_else(|| "sidecar not ready".to_string())
}

#[tauri::command]
pub async fn get_local_auth_token(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.sidecar.local_token().await)
}

// secure_storage_* commands log every call so support tickets can be
// diagnosed without DevTools. We only log keys (which are well-known
// constants like "user_access_token") and lengths/presence of values
// — never the actual JWT/refresh-token contents. If keyring fails
// (sandbox issues, missing entitlements on ad-hoc signed builds),
// the error is logged AND propagated to the JS layer so frontend can
// show a proper error instead of looking like a silent success.
#[tauri::command]
pub fn secure_storage_set(key: String, value: String) -> Result<(), String> {
    let value_len = value.len();
    match secure_storage::set(&key, &value) {
        Ok(()) => {
            log::info!("secure_storage_set ok key={key} len={value_len}");
            Ok(())
        }
        Err(e) => {
            log::error!("secure_storage_set FAILED key={key} len={value_len}: {e}");
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub fn secure_storage_get(key: String) -> Result<Option<String>, String> {
    match secure_storage::get(&key) {
        Ok(Some(v)) => {
            log::info!("secure_storage_get hit key={key} len={}", v.len());
            Ok(Some(v))
        }
        Ok(None) => {
            log::warn!("secure_storage_get miss key={key}");
            Ok(None)
        }
        Err(e) => {
            log::error!("secure_storage_get FAILED key={key}: {e}");
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub fn secure_storage_delete(key: String) -> Result<(), String> {
    match secure_storage::delete(&key) {
        Ok(()) => {
            log::info!("secure_storage_delete ok key={key}");
            Ok(())
        }
        Err(e) => {
            log::error!("secure_storage_delete FAILED key={key}: {e}");
            Err(e.to_string())
        }
    }
}

// print_pdf — impresión real (antes: stub que devolvía Ok y el FE cantaba
// "Enviado a la impresora" sin imprimir nada). Escribe el PDF a un temp y
// usa el verbo Print de la asociación de PDF del sistema; si la asociación
// no expone ese verbo (típico: Edge como visor default, sin Acrobat — el
// caso normal en las PCs de los gyms), cae a ABRIR el visor por defecto.
// Devuelve "printed" | "opened" para que el FE ponga el copy honesto
// ("imprime desde el visor") en vez de un éxito falso.
#[tauri::command]
pub async fn print_pdf(bytes: Vec<u8>) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("tinta-comprobante-{stamp}.pdf"));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    // Procesos del shell bloqueantes — fuera del hilo principal para no
    // congelar el webview.
    tauri::async_runtime::spawn_blocking(move || print_or_open(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(target_os = "windows")]
fn print_or_open(path: &std::path::Path) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    // Sin esto, powershell/cmd parpadean una consola frente al operador.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let p = path.display().to_string();
    // $ErrorActionPreference='Stop' vuelve terminante el "verbo no
    // soportado" → exit code 1 → caemos al open. Comillas simples de PS se
    // escapan duplicándolas (el temp path no trae, pero por si acaso).
    let script = format!(
        "$ErrorActionPreference='Stop'; Start-Process -FilePath '{}' -Verb Print",
        p.replace('\'', "''")
    );
    let printed = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if printed {
        return Ok("printed".into());
    }
    let opened = std::process::Command::new("cmd")
        .args(["/C", "start", "", &p])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if opened {
        Ok("opened".into())
    } else {
        Err("no se pudo imprimir ni abrir el comprobante".into())
    }
}

#[cfg(target_os = "macos")]
fn print_or_open(path: &std::path::Path) -> Result<String, String> {
    // lp manda a la impresora default de CUPS; sin impresora configurada
    // falla y abrimos Preview (máquina de dev — suficiente).
    let printed = std::process::Command::new("lp")
        .arg(path)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if printed {
        return Ok("printed".into());
    }
    let opened = std::process::Command::new("open")
        .arg(path)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if opened {
        Ok("opened".into())
    } else {
        Err("no se pudo imprimir ni abrir el comprobante".into())
    }
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn print_or_open(path: &std::path::Path) -> Result<String, String> {
    let opened = std::process::Command::new("xdg-open")
        .arg(path)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if opened {
        Ok("opened".into())
    } else {
        Err("no se pudo abrir el comprobante".into())
    }
}

// save_file — guardar con diálogo nativo. `<a download>` con blob: es un
// no-op dentro de WebView2 (Tauri no cablea el download handler de wry),
// así que "Descargar" mostraba éxito sin escribir NADA a disco. El FE nos
// pasa los bytes; acá va el diálogo + write. Devuelve la ruta elegida, o
// None si el operador canceló (el FE no toastea nada en ese caso).
#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    bytes: Vec<u8>,
    suggested_name: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let ext = std::path::Path::new(&suggested_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    // blocking_save_file no debe correr en el hilo principal (deadlock
    // documentado del plugin) — spawn_blocking igual que print_pdf.
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dlg = app.dialog().file().set_file_name(&suggested_name);
        if !ext.is_empty() {
            let exts = [ext.as_str()];
            dlg = dlg.add_filter(ext.to_uppercase(), &exts);
        }
        dlg.blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

// El updater de Tauri (Windows/NSIS) termina el proceso con
// std::process::exit al aplicar el update — RunEvent::Exit nunca corre,
// el sidecar queda huérfano y bloquea tinta-sidecar.exe justo cuando el
// instalador intenta sobreescribirlo ("error opening file for writing").
// El FE lo invoca entre download() e install() para soltar el binario y
// el puerto ANTES de lanzar el NSIS. El hook PREINSTALL del instalador
// es la red para los huérfanos que este camino limpio no cubre (crash
// de la app, updates desde versiones sin este comando).
#[tauri::command]
pub async fn shutdown_sidecar(state: State<'_, AppState>) -> Result<(), String> {
    state.sidecar.shutdown().await;
    Ok(())
}

// ---------------------------------------------------------------------------
// Actualización segura (ver boot_guard.rs)
// ---------------------------------------------------------------------------

// Base del cloud (https://api.entinta.app) sacada del endpoint del updater
// en tauri.conf.json, para no duplicar la URL en otro lado.
fn cloud_base(app: &AppHandle) -> Result<String, String> {
    let endpoint = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.get(0))
        .and_then(|e| e.as_str())
        .ok_or_else(|| "sin endpoint del updater en tauri.conf.json".to_string())?;
    let idx = endpoint
        .find("/api/v1/")
        .ok_or_else(|| format!("endpoint del updater inesperado: {endpoint}"))?;
    Ok(endpoint[..idx].to_string())
}

// Una descarga de instaladores a la vez: si dos llamadas coinciden (otra
// ventana, un reintento), la segunda espera y encuentra el archivo listo.
static INSTALLER_DOWNLOADS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())
}

// Baja el instalador de `version` desde su manifest en el cloud
// (GET /releases/version/windows/<v>), verificando la firma ed25519 con el
// mismo pubkey del updater, y lo guarda en backups/ con su sha256.
// Ok(false) = el cloud no tiene esa versión.
async fn ensure_installer(app: &AppHandle, version: &str, keep: &[String]) -> Result<bool, String> {
    use tauri_plugin_updater::UpdaterExt;
    let dir = boot_guard::app_dir().map_err(|e| e.to_string())?;
    let (d, v) = (dir.clone(), version.to_string());
    if blocking(move || boot_guard::has_installer(&d, &v)).await? {
        return Ok(true);
    }
    let url = format!("{}/api/v1/releases/version/windows/{}", cloud_base(app)?, version);
    let url = url.parse().map_err(|e| format!("url inválida {url}: {e}"))?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        // El manifest es de una versión exacta: aceptarlo aunque no sea "más
        // nueva" que la instalada. Sólo se usa para bajar y verificar.
        .version_comparator(|_, _| true)
        // Tope de toda la descarga (~40 MB): una conexión atorada no deja
        // «Preparando…» colgado para siempre; el FE reintenta después.
        .timeout(std::time::Duration::from_secs(30 * 60))
        .build()
        .map_err(|e| e.to_string())?;
    let Some(release) = updater.check().await.map_err(|e| e.to_string())? else {
        log::warn!("update: el cloud no tiene el instalador de {version}");
        return Ok(false);
    };
    // download() verifica la firma contra el pubkey embebido antes de
    // devolver los bytes: un instalador alterado nunca llega a disco.
    let bytes = release
        .download(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    let (v, keep) = (version.to_string(), keep.to_vec());
    let path = blocking(move || {
        let keep: Vec<&str> = keep.iter().map(String::as_str).collect();
        boot_guard::store_installer(&dir, &v, &bytes, &keep)
    })
    .await?
    .map_err(|e| e.to_string())?;
    log::info!("update: instalador de {version} guardado en {}", path.display());
    Ok(true)
}

#[derive(serde::Serialize)]
pub struct PreparedFiles {
    /// Instalador de la versión instalada (a dónde se regresa).
    pub current: bool,
    /// Instalador de la versión nueva (el que se instala).
    pub new: bool,
}

// En segundo plano, en cuanto el FE ve una versión nueva: deja en backups/
// el instalador verificado de la versión ACTUAL y el de la NUEVA. El aviso
// «Actualizar ahora» no aparece hasta tener los dos. Fuera de Windows no hay
// instaladores (dev en macOS): reporta ambos listos.
#[tauri::command]
pub async fn prepare_update_files(
    app: AppHandle,
    current_version: String,
    new_version: String,
) -> Result<PreparedFiles, String> {
    if !cfg!(target_os = "windows") {
        return Ok(PreparedFiles { current: true, new: true });
    }
    let _one_at_a_time = INSTALLER_DOWNLOADS.lock().await;
    let keep = vec![current_version.clone(), new_version.clone()];
    let new = ensure_installer(&app, &new_version, &keep).await?;
    let current = ensure_installer(&app, &current_version, &keep).await?;
    Ok(PreparedFiles { current, new })
}

// «Actualizar» del operador. Apaga el sidecar (la copia de la base tiene que
// ser consistente y el instalador necesita soltar tinta-sidecar.exe), copia
// la base, deja la versión nueva «a prueba» y lanza el instalador revisando
// que Windows lo haya arrancado (el plugin ignora ese resultado y cierra la
// app aunque le den «No» al permiso).
//   - Windows lo arrancó → la app se cierra para que se instale.
//   - Le dieron «No» → se cancela, el sidecar vuelve y Tinta sigue abierta:
//     Ok("permission-denied").
// `allow_without_backup` sólo desde el aviso bloqueante de versión
// incompatible: sin actualizar la PC no puede operar, así que se instala
// aunque falte el instalador de la versión actual (la base sí se copia).
#[tauri::command]
pub async fn apply_update(
    app: AppHandle,
    state: State<'_, AppState>,
    from: String,
    to: String,
    allow_without_backup: bool,
) -> Result<String, String> {
    if !cfg!(target_os = "windows") {
        return Err("la actualización sólo se instala en Windows".into());
    }
    if state.guard.mode() != update_guard::Mode::Normal {
        return Err("hay una actualización a prueba; intenta en unos minutos".into());
    }
    let dir = boot_guard::app_dir().map_err(|e| e.to_string())?;
    let (d, f, t) = (dir.clone(), from.clone(), to.clone());
    let (installer, has_backup) = blocking(move || {
        (boot_guard::verified_installer(&d, &t), boot_guard::has_installer(&d, &f))
    })
    .await?;
    let Some(installer) = installer else {
        return Err(format!("no está descargada la versión {to}"));
    };
    let require_backup = !allow_without_backup;
    if require_backup && !has_backup {
        return Err(format!("no hay copia del instalador de la versión {from}"));
    }

    state.sidecar.shutdown().await;
    sidecar::kill_for_update();
    let resume = |app: AppHandle| {
        let sm = app.state::<AppState>().sidecar.clone();
        tauri::async_runtime::spawn(async move { sm.resume(app).await });
    };
    let (d, f, t) = (dir.clone(), from.clone(), to.clone());
    match blocking(move || boot_guard::prepare(&d, &f, &t, require_backup)).await? {
        Ok(p) => log::info!(
            "update: {} → {} preparada (copia de la base: {}, respaldo: {})",
            p.from,
            p.to,
            p.db_backup,
            p.installer.is_some()
        ),
        Err(e) => {
            resume(app);
            return Err(e.to_string());
        }
    }
    if boot_guard::launch_installer(&installer) {
        log::info!("update: instalador de {to} lanzado; se cierra Tinta");
        std::process::exit(0);
    }
    log::warn!("update: Windows no lanzó el instalador de {to} (¿permiso negado?)");
    boot_guard::cancel_prepared(&dir);
    resume(app);
    Ok("permission-denied".into())
}

// Estado de la prueba de la versión nueva: el FE no busca ni descarga
// actualizaciones mientras no sea "normal".
#[tauri::command]
pub fn update_guard_state(state: State<'_, AppState>) -> update_guard::Mode {
    state.guard.mode()
}

// La pantalla principal cargó y el sidecar le respondió /health: parte de
// lo que confirma una versión recién instalada.
#[tauri::command]
pub fn report_app_healthy(window: tauri::Window, state: State<'_, AppState>) {
    if window.label() == "main" {
        state.guard.report_healthy();
    }
}

// Versión que se regresó por no arrancar: el FE no la vuelve a ofrecer.
#[tauri::command]
pub fn get_skipped_update_version() -> Option<String> {
    boot_guard::skipped_version(&boot_guard::app_dir().ok()?)
}

// Lee el marker de vuelta atrás. El FE lo consulta al arrancar para avisar
// que se regresó a la versión anterior porque la nueva no arrancó. Sin
// marker → None.
#[tauri::command]
pub fn read_auto_rollback_marker() -> Option<boot_guard::RollbackMarker> {
    boot_guard::read_marker()
}

#[tauri::command]
pub fn clear_auto_rollback_marker() {
    boot_guard::clear_marker();
}
