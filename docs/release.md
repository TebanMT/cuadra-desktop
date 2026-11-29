# Cómo cortar un release de Tinta Desktop

Este doc cubre el flujo de auto-updates implementado en ADR-005. Para los
instaladores web (descargas iniciales desde el landing), seguir usando el
tag `desktop-v*` que dispara `build-desktop.yml` — ese pipeline sube a
`dl.entinta.app` y NO toca el manifest del updater.

El flujo de **auto-update** usa el tag `v*.*.*` (SemVer) que dispara
`release.yml`.

---

## 1. Pre-requisitos (una sola vez)

### 1.1 Keypair ed25519 para el updater

Tauri firma cada bundle con una llave ed25519. La pública va embebida en el
binario (en `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`), la
privada vive en GitHub Actions como secret.

```bash
# Genera el keystore. Te pide pass twice; guardá esa pass.
pnpm tauri signer generate -w ~/.tauri/tinta-updater.key

# La salida imprime el contenido PRIVATE_KEY (base64) y la PUBLIC KEY.
# Si necesitás recuperar la pública después:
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

Actions → **Release** → Run workflow con `rollout = 100`: registra la
versión ya liberada y mueve `latest/` en la misma corrida.

---

## 3. Si algo falla

### 3.1 Detener una versión

Actions → **Liberar versión** con la versión y `rollout = 0`: vuelve a ser
sólo piloto y los gyms que todavía no la instalaron dejan de recibirla.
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
telemetry.

### 3.3 Registrar manualmente (si el POST automático falló)

Si el job `publish` perdió el POST al cloud, los binarios igual están en
R2. Registrar con el mismo endpoint que usa el pipeline:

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

Desde la actualización segura (28-nov-2026):

1. **Buscar.** Al abrir y cada 6 h, con el `gym_id` (piloto primero).
2. **Preparar en segundo plano.** Descarga la versión nueva (firma
   ed25519 verificada) y guarda el instalador verificado de la versión
   **actual** en `%APPDATA%/app.tinta.desktop/backups/`, pedido a
   `GET /api/v1/releases/version/windows/<versión>`. Sin ese respaldo no
   se ofrece instalar.
3. **Avisar, nunca forzar.** Arriba aparece «Hay una versión nueva de
   Tinta» con «Actualizar ahora» / «Más tarde» (4 h). Tinta se instala
   para todos los usuarios de la PC, así que **Windows pide permiso en
   cada actualización**: alguien tiene que dar «Sí». Por eso no hay
   instalación nocturna ni al cerrar.
4. **Instalar.** Apaga el sidecar, copia `tinta.db` (+ `-wal`/`-shm`) a
   `backups/db-antes-de-actualizar/`, deja la versión nueva «a prueba»
   (`update-pending.json`) y lanza el instalador.
5. **Prueba.** La versión nueva queda confirmada cuando el sidecar
   arranca (migraciones incluidas) y aguanta 15 s. Si el sidecar se rinde,
   o si dos arranques seguidos no llegan a confirmarse, se hace la vuelta
   atrás (en el tercero).
6. **Vuelta atrás.** Restaura la copia de la base, reinstala la versión
   anterior desde el respaldo (otra vez «Sí» de Windows), marca la versión
   fallida para no ofrecerla de nuevo (`update-skip.json`) y avisa al
   operador. Si no hay instalador de respaldo o Windows no da permiso,
   avisa que llamen a soporte.

Pendiente de validar en Windows real (gym piloto): instalador `/UPDATE`
hacia una versión anterior y el flujo de vuelta atrás completo.
