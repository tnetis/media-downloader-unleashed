# AGENTS.md — Media Downloader Unleashed

Guía operativa para mantener, auditar y publicar esta extensión sin romper los flujos existentes.

## 1. Identidad del proyecto

- **Extensión WebExtension para Firefox** (MV3): descarga vídeo, audio, subtítulos y manifiestos HLS/DASH desde el navegador.
- **Repo de trabajo/publicación:** `https://github.com/tnetis/media-downloader-unleashed` (rama `main`).
- **Upstream original:** `https://github.com/helloyanis/media-downloader-unleashed` (solo consulta; no hacer push allí).
- **Versión actual:** `4.3.6` en `src/manifest.json`.
- **ID de extensión:** `{dab9a10d-f9c5-4e8d-9351-67531e85b508}`.
- **Plataforma objetivo:** Firefox escritorio y **Firefox Nightly Android** (`gecko.strict_min_version 140`, `gecko_android.strict_min_version 142`). Chromium no está soportado actualmente.
- **Licencia:** MIT (`LICENSE.md`); conservar avisos de copyright.

## 2. Estructura del repositorio

```text
src/
  manifest.json
  detector.js              # webRequest, detección, sniffing y caché de respuestas
  downloader.js            # descargas raw/HLS/DASH, progreso, cola Android, prompts
  popup.html / popup.js    # UI principal (Home, Descargas, Ajustes)
  settings.js              # ajustes, permisos, reset, búsqueda de ajustes
  mediaPreviewer.*         # previsualizador de medios
  translations.js          # data-translate y atributos traducibles
  styles/style.css         # estilos propios (no tocar mdui.css)
  icons/icons.svg          # sprite de iconos
  icons/file_save.svg      # icono de la extensión
  shared/
    media-types.js         # extensiones, MIME, tipos de medio, helpers URL/nombre
    settings.js            # claves/defaults y helpers de flags
    request-utils.js       # cabeceras prohibidas, referer, bodies reconstruidos
    cache.js               # IndexedDB v2: network-cache y queued-downloads
    parsers.js             # HLS/DASH, duraciones ISO, BaseURL, timeline, sustitución MPD
  libraries/               # MDUI, hls.js y client-zip (vendorizados; no editar sin motivo)
  _locales/{en,de,fr,pt}/messages.json
.github/
  workflows/build.yml      # validación + empaquetado XPI en Actions
  ISSUE_TEMPLATE/          # bug_report.yml y media_request.yml
```

No hay bundler ni paso de compilación local: el navegador carga directamente `src/`. El CI valida sintaxis/JSON y empaqueta `src/` como `.xpi`.

## 3. Orden de carga (crítico)

Los scripts son **clásicos** y comparten el espacio global; el orden importa.

- **Background (`src/manifest.json` → `background.scripts`):**
  1. `shared/media-types.js`
  2. `shared/settings.js`
  3. `shared/request-utils.js`
  4. `shared/cache.js`
  5. `shared/parsers.js`
  6. `detector.js`
  7. `downloader.js`
  8. `libraries/client-zip.js`
- **Popup (`src/popup.html`):**
  `shared/media-types.js` → `shared/settings.js` → `shared/request-utils.js` → `shared/cache.js` → `shared/parsers.js` → `popup.js` → `translations.js` → `settings.js` (este último dentro del panel de ajustes) y `libraries/mdui.global.js`.
- **Previsualizador (`src/mediaPreviewer.html`):**
  `shared/media-types.js` → `shared/settings.js` → `shared/request-utils.js` → `translations.js` → `mediaPreviewer.js`.

Reglas:
- Si añades un archivo compartido, cárgalo en **todos** los contextos que lo usen y en el orden correcto.
- No redeclares `const`/funciones globales que ya existan en `shared/` (`openCacheDB`, `getFileName`, `getDirectoryUrl`, `isEnabledSetting`, etc.).
- Puedes usar `node --check` para sintaxis, pero no detecta símbolos no cargados en runtime: revisa siempre el orden de scripts.

## 4. Arquitectura y flujos

### 4.1 Detección y captura (`detector.js`)

- Escucha `webRequest`:
  - `onBeforeRequest`: captura cuerpos (`requestBody`) y monta `filterResponseData` para leer respuestas.
  - `onBeforeSendHeaders`: guarda cookies por `requestId` en memoria y permite inyectar cookies guardadas en peticiones de la propia extensión (se elige la cookie no vacía más reciente de la URL).
  - `onSendHeaders`: guarda cabeceras y, si procede, añade la petición a `browser.storage.session` bajo la URL.
  - `onHeadersReceived`: detecta MIME/URL, actualiza o crea la entrada de la petición y dispara el procesado de respuestas capturadas.
- **MV3 event page:** los listeners de `webRequest` y `cacheListener` se registran síncronamente en la evaluación inicial del script (no dentro de callbacks async). Los ajustes se leen después en `initCacheState()` y se mantienen en flags globales actualizados con `storage.onChanged`. No mover `addListener` detrás de un `await`.
- La lista de peticiones por URL se guarda en **`browser.storage.session`**. Está limitada a 1000 entradas por URL.
- Claves reservadas en `storage.session` que no deben tratarse como URLs:
  `completedDownloads`, `failedDownloads`, `queuedAndroidDownloads`, `pendingPopupState`, `segmentParamOverrides`, `cacheInitialized`, `ongoingDownloadsState`.
- `headersReceivedListener`, `upsertSniffedTextMediaRequest`, `removeSessionRequest` y `recordParamDiff` usan `withUrlLock()` para serializar read-modify-write. **Mantén este patrón** si añades escrituras a `storage.session`. `clearStorage` también bloquea por clave y preserva `queuedAndroidDownloads`, `pendingPopupState`, `segmentParamOverrides`, `cacheInitialized` y `ongoingDownloadsState`.
- Las entradas se emparejan siempre por `requestId`: `onHeadersReceived` actualiza solo el placeholder de esa petición y `recentlyReceivedResponses` evita que un `onSendHeaders` lento cree placeholders fantasma tras una respuesta/redirección.
- Respuestas `text/plain` se inspeccionan con `detectPlainTextMediaMime()` (HLS/DASH/WebVTT) antes de entrar en la lista.
- Cada petición guarda `responseStatus`, `isPartialResponse` y `contentRange` (ver `getResponsePartialState()` en `shared/media-types.js`). Las respuestas `206`/parciales no se cachean ni se procesan con `filterResponseData`; el popup las oculta por defecto y las agrupa por URL base normalizada (ignorando parámetros volátiles de rango/firma). `downloadRawMedia` rechaza fragmentos parciales tanto en fetch como en descarga nativa.
- La caché de cuerpos vive en IndexedDB `MediaCacheDB`:
  - store `network-cache` (`keyPath: "url"`): respuestas cacheadas.
  - store `queued-downloads` (`keyPath: "id"`): blobs de descargas Android en cola.
  - `DB_VERSION = 2` en `shared/cache.js`; `openCacheDB()` usa conexión singleton con `onversionchange`.
  - Las respuestas de ventana privada se guardan bajo la clave `private:<url>` (`getCacheKey(url, incognito)` en `shared/cache.js`); normales y privadas no comparten entradas. `fetchWithCache(..., incognito)` y `readCachedBodyText` deben usar el flag correcto.
  - `cacheListener` ignora peticiones cuyo origen es `moz-extension:`/`chrome-extension:` para no duplicar en memoria las descargas/fetch de la propia extensión.
- `clearCacheOncePerSession()` vacía la caché y la cola de blobs **una vez por sesión** usando la marca `cacheInitialized` de `storage.session`; devuelve una promesa compartida y `storeInCache` espera a que termine. No volver a borrar la caché en cada carga del background: el event page se recarga durante la sesión.
- Las cabeceras/cuerpos/cookies temporales viven en `Map`s y se limpian al procesar la respuesta. No persistir cookies ni loguearlas en consola. No registrar cabeceras, cuerpos, claves HLS ni `details` completos.

### 4.2 Descargas (`downloader.js`)

Flujos principales:
- `downloadRawMedia`: archivo directo. Método `fetch` o `browser.downloads`. En método nativo espera a `browser.downloads.onChanged` (`complete`/`interrupted`) antes de notificar fin. Las peticiones POST/no-GET pasan automáticamente a `fetch` (el API nativo no puede reenviar cuerpo). Aplica `applySegmentParamOverrides()` en ambos métodos.
- `downloadM3U8Offline`: descarga HLS, variantes, claves `AES-128`, init maps, segmentos; concatena `.ts`/fMP4; detecta `SAMPLE-AES` para aviso DRM (no descifra DRM). Soporta `#EXT-X-BYTERANGE` (segmentos y `EXT-X-MAP` con `Range`) y parsea `#EXT-X-KEY`/`#EXT-X-MAP` con `parseM3U8Attributes()` (no regex sobre la línea completa). Las URLs derivadas se resuelven contra la URL final tras redirecciones (`res.url`).
- `downloadMPDOffline`: descarga DASH, representaciones, `SegmentTemplate`/`SegmentList`/`SegmentBase`, reescribe el MPD si `mpd-fix` está activo y genera ZIP (fetch) o descarga archivos nativos (browser). Los inputs de ZIP se piden de forma perezosa para no agotar conexiones. En `mpd-fix` se eliminan los `<BaseURL>` originales y las rutas locales se prefijan por representación (`rep_<id>/...`) para evitar colisiones entre pistas; los recursos derivados se piden con GET y sin cuerpo.
- En Android con método `fetch`, `queueAndroidDownload()` guarda el blob en IndexedDB (`queued-downloads`) y una entrada ligera en `queuedAndroidDownloads`; las mutaciones de la cola usan `withAndroidQueueLock()` (`withUrlLock('__androidQueue__')`). El popup procesa entradas y pide al background `removeQueuedAndroidDownloads` con las ya procesadas (no reescribe la cola entera). No volver a persistir `blob:` URLs.
- `ongoingDownloads` se serializa en `ongoingDownloadsState` (con throttle). Al arrancar el background, `recoverInterruptedDownloads()` marca como fallidas las descargas que quedaron colgadas por suspensión del event page y limpia `pendingPopupState` huérfano.
- `handleDownloadCompletion()` usa `withUrlLock('__downloadStatus__')` para serializar `completedDownloads`/`failedDownloads`; esperar (`await`) siempre su finalización antes de notificar/retornar.
- Prompts al usuario (`requestPopupPrompt`): registra el resolver antes de escribir `pendingPopupState`; el popup responde con `{ action: 'popupResolved', requestId, result }`. `popupResolved` limpia siempre `pendingPopupState`. Los flujos DASH comprueban `signal.aborted` entre prompts y relanzan `DOWNLOAD_CANCELLED` al cancelar.
- Cancelación: `cancelDownload` cancela `downloadId` nativo si existe, aborta el `AbortController` y resuelve prompts pendientes.
- Comunicación UI: usar `notifyUi()` en el background para evitar rechazos no capturados si el popup está cerrado. Los mensajes de descarga se registran solo con `action`, nunca con el objeto completo.

Reglas:
- Toda resolución de URLs relativas debe usar `getDirectoryUrl(url)` o `new URL(relative, baseUrl)`. **Nunca** `substring(lastIndexOf('/'))`: falla con query strings que contienen `/`.
- En MPD respetar la jerarquía de `<BaseURL>` MPD → Period → AdaptationSet → Representation con `resolveMpdBaseUrl()`.
- `SegmentTimeline` se expande con `computeSegmentTimelineStartTimes()` (soporta `r="-1"`). No reimplementar el cálculo. Todo conteo de segmentos DASH pasa por `validateDashSegmentCount()` (`MAX_DASH_SEGMENTS = 100000`); no desactivar el límite.
- En `shared/parsers.js`, buscar `SegmentTemplate`/`SegmentList`/`SegmentBase` en hijos directos y heredar atributos `Period → AdaptationSet → Representation`; no usar `getElementsByTagNameNS` sobre todo el `AdaptationSet` para el template efectivo.
- Los MPD multi-period se rechazan con error explícito; si se implementan, actualizar también `shared/parsers.js` y el downloader.
- Para cabeceras prohibidas usar `isForbiddenRequestHeader()`; para bodies usar `getRequestFetchBody()`; para referer `getRequestReferer()`. `getRequestFetchBody()` entiende `requestBody.formData` de Firefox (`{campo:[valores]}`), `application/x-www-form-urlencoded` y multipart (reutiliza el boundary original si es texto); los ficheros multipart complejos no se garantizan.
- No asumir que `request.requestHeaders` existe. No reproducir método/cuerpo original en subrecursos (playlists hijas, segmentos, claves, init maps): siempre GET.
- `sanitizeFileName()` se aplica a nombres de archivo y sufijos; `sanitizeZipPath()` se aplica a **todo** path que entre en ZIP o `downloads.download`, eliminando `..`, unidades, UNC y caracteres inválidos (evita Zip Slip).

### 4.3 Popup (`popup.html`, `popup.js`, `settings.js`)

- Pestañas MDUI: `Home` (`value="home"`), `Downloads` (`value="downloads"`), `Settings` (`value="settings"`).
- La lista de medios se construye en `loadMediaList()`:
  - Lee ajustes de detección y mensajes de `getMediaRequests`/`getOngoingDownloads`.
  - Agrupa variantes de rango por URL base (`getMediaGroupKey()`), prioriza manifiestos > respuestas completas > fragmentos y oculta los fragmentos salvo que el usuario active “Show fragments”.
  - Elige `primaryRequest` para mostrar/ordenar, pero conserva el array `requests` en su orden original del background: el `<mdui-select>` usa índices de ese array y `downloadFile`/`mediaPreviewer` los resuelven contra `getMediaRequests`. No ordenar `entry.requests`.
  - Aplica búsqueda, filtro por tipo y ordenación; usa `loadToken` para descartar cargas obsoletas.
  - Renderiza tarjetas `.media-card` con icono sprite, metadatos, selector de tamaño, botón descargar y menú overflow (copiar/previsualizar).
  - Mantiene `activeProgressListeners` para limpiar listeners al refrescar.
- Estados: `#media-loading-state`, `#media-error-state` (con reintento), `#media-empty-state`, `#media-list-footer`.
- `buildManifestSegmentIndex()` solo marca `hasReadableManifest = true` si `collectSegmentUrlsFromManifest()` extrae segmentos; si no (HLS maestro, SegmentBase, manifiesto no reconocido), `shouldHideSegment()` debe poder aplicar sus heurísticas.
- La pestaña Downloads muestra descargas activas y en cola; `scheduleDownloadActivityRefresh()` hace throttle (no reinicia el timer en cada mensaje) y `refreshDownloadActivityList()` usa token de generación para no duplicar filas.
- `downloadFile()` es un wrapper con marca `data-busy` sobre `downloadFileInner()` para bloquear dobles clics; el previewer usa `previewDownloadInFlight`. No quitar estas guardas.
- Seguridad UI: `showDialog()` usa `textContent` para errores; `showDialogCustom()` solo recibe HTML de i18n estático o valores escapados/saneados. `getFileName()` decodifica antes de sanear para que `%3C...%3E` no inyecte HTML en `innerHTML` de MDUI.
- Ajustes:
  - `settings.js` inicializa valores por defecto, listeners de radios/switches, permisos, color, búsqueda y reset global.
  - `resetAllSettings()` debe mantenerse sincronizado con cualquier ajuste nuevo.
  - “Reset dialog preferences” restablece `dialogPreferenceKeys` a `'0'` y `show-youtube-alert`/`android-incognito-download-warning` a `'1'` (para estos dos, `'1'` significa mostrar).
- Diálogos:
  - `showDialogCustom`/`showDialog` usan `mdui-dialog` con `close-on-esc` y `close-on-overlay-click`.
  - Los prompts de calidad usan `mdui-radio-group` (selección única), recuerdan la última selección en `last-stream-*`/`last-mpd-*` y muestran tamaño/duración estimados.
- Iconos: usar el sprite `src/icons/icons.svg` con `createSpriteIcon()`/`setSpriteIcon()` en JS y `<use href="icons/icons.svg#...">` en HTML. No añadir `<path>` inline duplicados.
- Evitar IDs duplicados en HTML/JS y estilos inline repetidos: usar clases CSS (`.media-card`, `.media-actions`, `.download-progress`, etc.).
- `#content` y `#loading` se ocultan/muestran con el atributo `hidden` y la regla global `[hidden] { display: none !important; }`.

### 4.4 Previsualizador (`mediaPreviewer.*`)

- Cabecera con volver, título, origen y botón de descarga.
- El botón de descarga usa el flujo real del background (`downloadRawMedia`, `downloadM3U8Offline` o `downloadMPDOffline`); para streams offline abre el popup para que funcionen los prompts de selección/DRM.
- HLS en modo `fetch`: cargar la **URL original del manifiesto** en Hls.js (nunca un `blob:` del manifiesto, porque rompe la resolución de URLs relativas) y aplicar cabeceras con `fetchSetup`. En método nativo usar `xhrSetup`.
- MPD/DASH no se previsualiza con `<video>` nativo; se muestra estado de error claro y se permite descargar desde el popup.

## 5. Cómo actualizar/ampliar la extensión

Checklist según el tipo de cambio:

- **Nuevo formato/extensión de medio:** edita solo `src/shared/media-types.js` (listas, MIME, extensiones por content-type). Revisa iconos/filtros en `popup.js` si hace falta.
- **Nuevo ajuste:** añade UI en `popup.html`, lectura/escritura en `settings.js`, valor por defecto en `initializeSettings()`, reset en `resetAllSettings()` y, si lo usa el background, lectura en `shared/settings.js`/`detector.js`/`downloader.js`.
- **Nueva acción de descarga:** implementa en `downloader.js`, añade mensaje en `popup.js`/`mediaPreviewer.js`, usa `notifyUi`, `registerAbortController`, `handleProgressUpdate` y `handleDownloadCompletion`, y añade claves i18n.
- **Nuevo parser HLS/DASH:** pon la lógica reutilizable en `shared/parsers.js` y úsala desde downloader/popup. No dupliques funciones de duración/sustitución/BaseURL.
- **Nuevo mensaje runtime:** documenta el `action`, responde siempre (`return Promise.resolve(...)` o `sendResponse`) y maneja el caso de popup cerrado.
- **Nuevo icono:** añade `<symbol id="...">` a `src/icons/icons.svg` y referencia el ID; no pegues paths en JS/HTML.
- **Nuevo texto UI:** añade la clave en `src/_locales/en/messages.json` con `message`, `description` y `placeholders` si aplica. Usa `data-translate`, `data-translate-placeholder`, `data-translate-label`, `data-translate-aria-label` o `browser.i18n.getMessage()`. No hardcodear inglés en JS/HTML.
- **Permiso nuevo:** añádelo a `src/manifest.json` solo si es imprescindible; documenta el motivo y revisa `settings.js` para permisos opcionales.
- **Nueva página/contexto:** añade sus scripts compartidos en el orden correcto (sección 3).
- **Versión:** actualiza `version` en `src/manifest.json` (y si se añade changelog/release, nómbralo por versión; `versionCode` no está en este manifiesto). No hay fastlane en este repo actualmente.

## 6. Validación y CI

Antes de pushear, como mínimo:

```bash
for f in src/*.js src/shared/*.js; do node --check "$f"; done
python3 - <<'PY'
import json, pathlib
for p in [pathlib.Path('src/manifest.json'), *pathlib.Path('src/_locales').glob('*/messages.json')]:
    json.load(open(p))
print('JSON OK')
PY
git diff --check
```

- No hay SDK de Android/Gradle ni tests unitarios en el repo. La validación real es compilar y ejecutar.
- **GitHub Actions** (`.github/workflows/build.yml`) se dispara en push a `main`, PR y `workflow_dispatch`:
  - `node --check` de todos los JS.
  - Validación JSON de `manifest.json` y locales.
  - Empaquetado de `src/` como `dist/media-downloader-unleashed.xpi`.
  - Subida del artifact `media-downloader-unleashed-xpi`.
- Si un push no dispara workflow (p. ej. tokens con permisos limitados), lanzar `workflow_dispatch` por API y verificar que el run termine en `success`.
- Para probar sin firmar:
  - **Escritorio:** `about:debugging#/runtime/this-firefox` → Cargar complemento temporal → seleccionar el XPI (o `web-ext run --source-dir src`).
  - **Android Nightly:** `npx web-ext run --target=firefox-android --source-dir=src --firefox-apk=org.mozilla.fenix --android-device=<id>` con ADB/depuración remota. El XPI sin firmar no se instala desde el navegador Android; para distribución hay que firmarlo en AMO (unlisted) o usar sideload de desarrollo.
- Para firmar (AMO unlisted/self-distribution): crear credenciales en `https://addons.mozilla.org/developers/addon/api/key/`, **subir `version` en `src/manifest.json`** si esa versión ya fue firmada y ejecutar:
  ```bash
  cd src
  npx web-ext sign --api-key=... --api-secret=... --channel=unlisted --artifacts-dir=../dist
  ```
  El XPI firmado resultante (`dist/*-an+fx.xpi`) se instala directamente en Firefox de escritorio. Las credenciales AMO no se guardan en el repo. También se puede subir el XPI en `https://addons.mozilla.org/developers/addon/submit/` eligiendo distribución self-distribution/unlisted.
- El repo no incluye `dist/`, `.xpi` ni `node_modules/` (ver `.gitignore`).

## 7. Flujo Git y publicación

- Trabajar en `src/` y archivos de configuración del repo; nunca commitear `dist/`, `.xpi`, `local.properties`, capturas temporales ni tokens.
- Remote de publicación: `origin` → `https://github.com/tnetis/media-downloader-unleashed.git`; upstream de consulta: `helloyanis/media-downloader-unleashed`.
- En este entorno Linux concreto, la carpeta canónica `/root/projects/media-downloader-unleashed` puede tener un `.git` legacy no escribible (objetos symlink en FS Android). Si falla escribir objetos git:
  1. Sincronizar el árbol de trabajo (sin `.git`) a `/tmp/opencode/media-downloader-push`.
  2. Commitear/pushear desde esa copia con el remote de `tnetis`.
  3. No copiar tokens en `.git/config` ni en ficheros del repo; pasarlos solo en la URL del comando de push y limpiar temporales.
- Para crear una release de prueba: descargar el artifact del run verde y adjuntarlo a una release/prerelease de GitHub; el XPI resultante es un ZIP con `manifest.json` en la raíz. Para actualizar una release existente, crear una nueva etiqueta/versión (`vX.Y.Z-testN`) en lugar de sobrescribir assets ya compartidos.

## 8. Deuda conocida / límites actuales

- **DRM:** solo se avisa y se permite continuar; no se descifra Widevine/FairPlay/SAMPLE-AES. HLS `AES-128` sí se descifra.
- **MPD:** multi-period no soportado (error explícito); no todos los MPDs complejos (p. ej. SegmentBase con rangos, `$Time$`/`$Number$` avanzados, IDs de representación repetidos entre AdaptationSets) están cubiertos.
- **Event page MV3:** las descargas en curso se persisten y se marcan como interrumpidas al reiniciar, pero los cuerpos/streams capturados por `filterResponseData` a mitad de petición no se pueden reconstruir tras suspensión. Los `Map` temporales de cabeceras/cuerpos/cookies son de vida corta y se limpian por petición.
- **Android:** el método nativo de descargas (`browser.downloads`) puede fallar; usar `Fetch API` y apertura en pestaña. La opción de ventana flotante/nueva ventana no es fiable en Android.
- **Chromium:** no soportado (depende de `background.scripts`, `filterResponseData` y APIs Firefox).
- **i18n:** `en` es la referencia; `de/fr/pt` pueden faltar claves nuevas y caen al locale por defecto. Si se añade UI nueva, añadir al menos la clave en `en`.
- **Progreso MPD en ZIP:** la barra mezcla conteo de archivos y bytes en algunos flujos; revisar si se toca el sistema de progreso.
- **`getRequestFetchBody` con `formData`:** reconstruye formularios de texto (`urlencoded`/multipart con boundary original); los ficheros multipart complejos no se garantizan porque `webRequest` no expone su contenido.
- **Caché privada:** las entradas `private:` no se borran automáticamente al cerrar la ventana privada; se limpian al inicio de la siguiente sesión de navegador o con “limpiar lista”. Si se quiere mayor aislamiento, añadir limpieza al cerrar la ventana privada.
- **Sin tests automatizados:** CI solo valida sintaxis, JSON y empaquetado. Cualquier cambio funcional debe probarse al menos en Firefox Nightly escritorio; los cambios de descarga/Android, en dispositivo real.
- **Rendimiento:** HLS/MPD grandes pueden consumir memoria; los ZIP de MPD se generan con client-zip y los segmentos se streaman de forma perezosa, pero el `.blob()` final sigue residente en memoria.
