# Cómo cortar un release de Tinta Desktop

Este doc cubre el flujo de releases y actualizaciones (ADR-005, rehecho
el 28-nov-2026). Todo sale de **un solo workflow**: el tag `v*.*.*`
(SemVer) dispara `release.yml`, que compila Windows y macOS, sube los
instaladores a `dl.entinta.app` y registra la versión en el cloud (sólo
para los gyms piloto). **Liberar versión** (`promote-release.yml`) la
libera a todos y mueve `desktop/latest/` (las descargas del landing).

`build-desktop.yml` y el tag `desktop-v*` están deprecados: el primero
quedó sólo como build manual de prueba (no publica nada).

---

## 1. Pre-requisitos (una sola vez)

### 1.1 Keypair ed25519 para el updater

Tauri firma cada bundle con una llave ed25519. La pública va embebida en el
binario (en `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`), la
privada vive en GitHub Actions como secret.

```bash
# Genera el keystore. Te pide pass twice; guarda esa pass.
pnpm tauri signer generate -w ~/.tauri/tinta-updater.key

# La salida imprime el contenido PRIVATE_KEY (base64) y la PUBLIC KEY.
# Si necesitas recuperar la pública después:
pnpm tauri signer sign --help   # (la public key está en el header del .pub)
cat ~/.tauri/tinta-updater.key.pub
```

Después:

1. **Public key** → reemplazar el valor de
   `src-tauri/tauri.conf.json::plugins.updater.pubkey` (hoy tiene el
   placeholder `REEMPLAZAR_CON_PUBKEY_REAL_VER_docs_release_md`). Commit y
   merge — el binario release-N+1 ya valida firmas con esta llave.
2. **Private key** → guardarla en GitHub Actions secrets:
   - `TAURI_SIGNING_PRIVATE_KEY` = contenido completo del archivo
     `~/.tauri/tinta-updater.key` (NO la pública, sí el privado completo
     con header `untrusted comment: ...`).
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = la pass del keystore.

> ⚠️ **Nunca** committear `~/.tauri/tinta-updater.key`. Si se filtra, hay
> que regenerar el par + bumpear la pubkey del binario en una release
> MAJOR (todos los clientes en versiones viejas quedan sin updates hasta
> que actualicen una vez con la pub vieja todavía válida).

### 1.2 Code signing Authenticode (Windows)

Pendiente hasta que tengamos el cert OV. Ver ADR-005 §3.1.

Mientras tanto, `release.yml` salta el step de signing si el secret
`WINDOWS_CERTIFICATE` no está configurado y deja un warning. Los binarios
sin firmar funcionan pero el SmartScreen los marca como "Unknown
publisher". Aceptable para el release MAJOR v1.0.0 si el cert no llegó.

Cuando el cert esté:

1. Exportar como `.pfx` con la pass.
2. `base64 -i cert.pfx -o cert.pfx.b64`.
3. Pegar el base64 en GitHub Secrets como `WINDOWS_CERTIFICATE`.
4. `WINDOWS_CERTIFICATE_PASSWORD` = la pass del PFX.

### 1.3 Secrets del cloud

Para que el pipeline registre la versión nueva en la tabla `releases` del
cloud automáticamente:

- `TINTA_CLOUD_URL` = `https://api.entinta.app`
- `RELEASES_ADMIN_TOKEN` = shared secret. Generar uno random
  (`openssl rand -hex 32`) y configurarlo:
  - En GH Secrets: `RELEASES_ADMIN_TOKEN=<hex>`
  - En el cloud (`.env` del VPS): `RELEASES_ADMIN_TOKEN=<mismo hex>`. El
    server lo lee al boot y deshabilita el endpoint si está vacío.

### 1.4 Gyms piloto (cloud)

Las versiones nuevas se registran con `rollout_percent = 0`: sólo las
reciben los gyms piloto. Se configuran en el `.env` del cloud
(`tinta-server.env`), separados por coma:

```bash
TINTA_RELEASE_PILOT_GYMS=<gym_id del gym piloto>[,<otro gym_id>]
```

Reiniciar el server después de cambiarlo. Vacío = nadie es piloto: una
versión nueva no le llega a nadie hasta liberarla (§2.4).

El desktop manda `X-Tinta-Gym-ID` al buscar actualizaciones desde la
versión que trae la actualización segura (28-nov-2026). Las versiones
anteriores (≤ 1.2.10) no lo mandan: para el cloud no son piloto y tampoco
instalan solas, así que esa primera versión se instala **una vez a mano**:

- Gym piloto: `https://dl.entinta.app/desktop/vX.Y.Z/Tinta-Setup.exe`
  (con rollout 0 no aparece en Ajustes → Sobre Tinta).
- Demás gyms, después de liberarla (§2.4): Ajustes → Sobre Tinta →
  Instalar ahora, o el enlace de `latest/`.

De ahí en adelante cada gym la recibe con el aviso de §5.

---

## 2. Cortar un release

### 2.1 Bump de versión

```bash
# Editar tres archivos al mismo tiempo:
#   1. src-tauri/tauri.conf.json::version
#   2. src-tauri/Cargo.toml::[package].version
#   3. package.json::version
# (idealmente con un script — por ahora manual hasta tener uno).
# release.yml revisa que las tres coincidan con el tag y se detiene si no:
# la app reporta la de tauri.conf.json y, si el cloud registra otra, la
# ofrecería en bucle y la prueba de §5 nunca se activaría.

git add src-tauri/tauri.conf.json src-tauri/Cargo.toml package.json
git commit -m "release: bump version to X.Y.Z"
```

### 2.2 Tag + push

```bash
git tag vX.Y.Z
git push origin main vX.Y.Z
```

El tag dispara `release.yml`. Tarda ~15-20 min. Resultado:

1. **R2** → `dl.entinta.app/desktop/vX.Y.Z/` con `Tinta-Setup.exe` (NSIS,
   el del updater), `Tinta.msi` y los DMG de macOS. `desktop/latest/` **no
   se mueve** todavía.
2. **Cloud manifest** → fila nueva en `releases` (`target_platform =
   windows`) con `rollout_percent = 0`: sólo los gyms piloto la ven.
3. **GitHub Releases** → `vX.Y.Z` como respaldo interno.

### 2.3 Gym piloto

En el gym piloto, Tinta la encuentra sola (al abrir y cada 6 h), la
descarga en segundo plano y muestra arriba «Hay una versión nueva de
Tinta». Se instala con «Actualizar ahora» → «Sí» de Windows (§5). Usarla
normal al menos un día de operación completo: check-ins, cobros, corte de
caja, sync.

### 2.4 Liberar a todos

Cuando el piloto está bien: GitHub → Actions → **Liberar versión** → Run
workflow → versión `X.Y.Z` (rollout `100`). El workflow:

1. Sube `rollout_percent` a 100 en el cloud → el resto de los gyms la
   recibe en su próxima búsqueda (≤ 6 h, o al abrir Tinta).
2. Copia `desktop/vX.Y.Z/*` a `desktop/latest/*` (descargas del
   landing/dashboard).

Mientras no se libere, los demás gyms siguen recibiendo la última versión
liberada (el cloud ofrece a cada gym la más nueva que le toca).

Un rollout parcial (ej. 25) también funciona: el cloud reparte por hash
del `gym_id`, pero `latest/` sólo se mueve con 100.

Métricas a mirar antes de liberar:

- `sync_*_total` en `/_internal/metrics` del cloud — no debe haber spike
  de `rejected_*`.
- Logs del cloud: `/api/v1/telemetry/update-event` sin `update_apply_failed`
  ni `auto_rollback` del piloto.

### 2.5 Hotfix urgente

Un hotfix **siempre es una versión nueva** (X.Y.Z+1): bump de §2.1, y
Actions → **Release** → Run workflow con el tag y `rollout = 100` para
registrarla ya liberada y mover `latest/` en la misma corrida. Sáltate el
piloto sólo si el fix es chico y la versión anterior está rompiendo algo
en todos los gyms.

**Nunca vuelvas a correr el release de una versión ya publicada** para
«arreglarla»: la recompilación produce otros bytes y los gyms ya tienen
guardado (y verificado) el instalador original para poder regresar. El
pipeline lo impide: si `desktop/vX.Y.Z/` ya existe con otros bytes o el
cloud ya tiene esa versión con otra firma, se detiene en rojo. Re-correr
con los mismos bytes (ej. sólo el job `publish`) sí es seguro.

### 2.6 Orden con el cloud

- **Primero el cloud, luego el desktop.** Despliega `cuadra-core` (cloud)
  antes de cortar la versión del desktop que lo necesita.
- **No enciendas en el cloud ni en el dashboard nada que necesite el
  schema de la versión N del desktop hasta que N esté liberada a todos**
  (§2.4) y los gyms la hayan instalado. Mientras tanto, los gyms con N-1
  verían el aviso de versión incompatible.

---

## 3. Si algo falla

### 3.1 Detener una versión

Actions → **Liberar versión** con la versión y `rollout = 0`: vuelve a ser
sólo piloto y los gyms que todavía no la instalaron dejan de recibirla
(justo antes de instalar, el desktop vuelve a preguntar al cloud, así que
aunque ya la hayan bajado no la instalan).
`latest/` no se toca; si ya apuntaba a la versión mala, súbelo a mano a la
anterior (copia `desktop/vX.Y.W/*` → `desktop/latest/*` en R2).

El cloud **nunca ofrece una versión más vieja** que la instalada (compara
SemVer), así que «re-publicar la anterior» ya no baja a nadie. Para los
gyms que ya instalaron la mala, el arreglo es una versión nueva (X.Y.Z+1)
con el fix, por §2.5 si es urgente.

### 3.2 La versión nueva no arranca en un gym

Eso lo resuelve el desktop solo (§5): restaura la copia de la base, vuelve
a instalar la versión anterior y no vuelve a ofrecer la que falló. El gym
ve «Tinta regresó a la versión anterior» y llega `auto_rollback` a la
telemetry (con la causa en `reason`).

Para diagnosticar, en `%APPDATA%/app.tinta.desktop/backups/` queda
`sidecar-<versión que falló>.log`, y los archivos de la base de la versión
fallida quedan como `tinta.db.descartada` (+ `-wal`) hasta la próxima
vuelta atrás. Si el operador eligió «Seguir con esta versión», la
telemetry trae `rolled_back=false`: llámales.

### 3.3 Registrar manualmente (si el POST automático falló)

Si el job `publish` falló al registrar (queda en rojo), los binarios igual
están en R2. Lo más simple es re-correr sólo ese job (mismos bytes, es
seguro). Si no, registrar con el mismo endpoint que usa el pipeline:

```bash
# El .sig es el del NSIS (artifact de la corrida o GitHub Release).
jq -n --arg sig "$(cat Tinta_X.Y.Z_x64-setup.exe.sig)" '{
  version: "X.Y.Z", target_platform: "windows", channel: "stable",
  url: "https://dl.entinta.app/desktop/vX.Y.Z/Tinta-Setup.exe",
  signature_ed25519: $sig, notes: "Tinta X.Y.Z. Mejoras y correcciones.",
  rollout_percent: 0, force_immediate: false
}' | curl -sS -X POST "$TINTA_CLOUD_URL/api/v1/admin/releases" \
  -H "Authorization: Bearer $RELEASES_ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d @-
```

---

## 4. SemVer dentro de Tinta

- **MAJOR (X.0.0)** — breaking change del schema o protocolo. Esta es la
  primera = `v1.0.0`. Bumpear sólo cuando la migración SQLite hace algo
  que clientes viejos NO pueden leer. El toast del operador es visible
  ("Tinta se actualizó a la versión 2.0").
- **MINOR (X.Y.0)** — features nuevas backward-compatible.
- **PATCH (X.Y.Z)** — bugfixes. Silenciosos.

Schema migrations llevan su propia numeración (ADR-002 §5). Un MAJOR
puede o no traer migración; un PATCH normalmente no.

---

## 5. Cómo se actualiza Tinta en el gym

Desde la actualización segura (28-nov-2026). Sólo la ventana principal
busca y avisa: el kiosko y la ventana flotante (las ven los socios) no.

1. **Buscar.** Al abrir y cada 6 h, con el `gym_id` (piloto primero). El
   cloud ofrece la versión **más alta** que le toca a ese gym, nunca una
   más vieja que la instalada.
2. **Preparar en segundo plano.** Rust baja, una descarga a la vez y con
   30 min de límite, el instalador de la versión nueva y el de la
   **actual** (`GET /api/v1/releases/version/windows/<versión>`), los dos
   con firma ed25519 verificada. Los guarda en
   `%APPDATA%/app.tinta.desktop/backups/` con su sha256 al lado, que se
   vuelve a revisar antes de usarlos. Sin los dos no sale el aviso; si
   falla la red, reintenta cada 30 min.
3. **Avisar, nunca forzar.** Arriba aparece «Hay una versión nueva de
   Tinta» con «Actualizar ahora» / «Más tarde» (4 h). Tinta se instala
   para todos los usuarios de la PC, así que **Windows pide permiso en
   cada actualización**: alguien tiene que dar «Sí». Por eso no hay
   instalación nocturna ni al cerrar.
4. **Instalar.** Primero vuelve a preguntar al cloud (si la versión se
   detuvo, ya no se instala). Luego apaga el sidecar y el lector de
   huellas, copia `tinta.db` (+ `-wal`) a `backups/`, deja la versión
   nueva «a prueba» (`update-pending.json`) y lanza el instalador
   revisando que Windows lo haya arrancado. Si en el permiso le dan
   «No», Tinta **sigue abierta** como estaba y avisa que no se instaló.
5. **Prueba.** La versión nueva queda confirmada cuando la pantalla
   principal cargó y el sidecar le respondió, **y** el sidecar lleva
   120 s arriba sin reiniciarse. Se regresa a la anterior si: el sidecar
   no queda listo en 10 min, la pantalla no reporta en 3 min después de
   que el sidecar quedó listo, el sidecar se reinicia 3 veces o se rinde,
   o dos arranques seguidos no llegan a confirmarse (en el tercero ni se
   levanta el sidecar). Mientras está a prueba no busca ni baja otra
   versión.
6. **Vuelta atrás.** Apaga el sidecar y el lector, guarda el log,
   cambia la base por la copia de antes de actualizar (los archivos de la
   versión nueva quedan como `*.descartada`; si algo falla a medio cambio
   se deshace y no se lanza nada) y reinstala la versión anterior desde
   el respaldo (otra vez «Sí» de Windows). Marca la versión fallida para
   no ofrecerla de nuevo (`update-skip.json`) y avisa al operador.
   - Si Windows no da permiso o no se pudo cambiar la base, el operador
     elige **«Reintentar»** o **«Seguir con esta versión»** (la base
     vuelve a quedar como estaba con la nueva). Nunca queda atorado en un
     ciclo.
   - Si no hay instalador de respaldo, sigue con la versión nueva sin
     tocar la base y avisa que llamen a soporte.
7. **Una sola instancia.** `tinta.lock` en la carpeta de datos impide
   abrir Tinta dos veces (dos sidecars sobre la misma base). Al
   reiniciarse sola espera hasta 15 s a que la anterior suelte el lock.

**Aviso de versión incompatible** (el cloud ya no acepta el schema de la
PC): se puede cerrar con «Seguir trabajando» (la operación sigue offline)
y ofrece «Actualizar ahora» aunque falte el instalador de la versión
actual (en ese caso no hay vuelta atrás y lo dice).

**Lo que la vuelta atrás NO cubre:**

- La llave de las huellas (GMK) y `uploads/` (fotos) no se restauran: si
  la versión nueva los cambió, se quedan así.
- En una PC con varias cuentas de Windows, cada cuenta tiene su propia
  carpeta de datos: la copia y la vuelta atrás son de la cuenta que
  actualizó.
- Un apagón a media instalación puede dejar archivos de las dos
  versiones; reinstalar la versión de `backups/` lo arregla.

Pendiente de validar en Windows real (gym piloto): instalador `/UPDATE`
hacia una versión anterior, «No» en el permiso de Windows y el flujo de
vuelta atrás completo.
