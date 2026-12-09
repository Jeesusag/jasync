# Jasync — especificación de producto y guía de implementación

**Versión del documento:** 1.0 · 5 de diciembre de 2026  
**Estado:** requisitos y diseño inicial; implementación pendiente.  
**Destinatario:** Codex / equipo de desarrollo.  
**Nombre del proyecto:** Jasync (`jasync`).  
**Repositorio previsto:** privado en GitHub, propietario pendiente de definir.

## 1. Instrucción inicial para Codex

Construir desde cero un servicio de sincronización autoalojado para Obsidian, compuesto por un complemento móvil/escritorio propio y un backend en Go, en un monorepositorio versionado con Git desde el primer commit. Entregar Docker Compose funcional, pruebas, CI, documentación y artefactos instalables del complemento. No limitarse a generar un plan ni una maqueta: implementar por incrementos verificables, comenzando por el esqueleto y una prueba vertical con archivos ficticios.

Antes de modificar archivos, inspeccionar el directorio, el estado de Git y las instrucciones existentes. Si el directorio está vacío, inicializar el proyecto; si ya contiene un repositorio, preservarlo. Mantener el código y el diseño de sincronización propios; se permite usar la plantilla oficial de Obsidian y bibliotecas mantenidas, pero no copiar, bifurcar ni instalar Self-hosted LiveSync como solución. No publicar repositorios, abrir puertos, desplegar en servidores reales ni usar credenciales sin autorización. No introducir datos personales o hospitalarios en pruebas. No afirmar que una capacidad funciona en iOS, que el sistema es seguro o que Docker se verificó si no se ejecutó la prueba correspondiente.

Prioridad de diseño: **integridad y recuperación de datos > seguridad > compatibilidad móvil > rapidez de sincronización > comodidad**. Seguridad y recuperación son condiciones de lanzamiento, no mejoras opcionales. Mantener un registro de decisiones (ADR), supuestos, resultados de pruebas y pendientes.

## 2. Contexto y objetivo

Obsidian guarda las notas localmente en una bóveda, normalmente como archivos Markdown y adjuntos. Su sincronización oficial es un servicio distinto de la aplicación. Se evaluaron iCloud, Git, complementos de terceros y Self-hosted LiveSync; no se eligió LiveSync por preferir control directo sobre el código y la infraestructura. La decisión no implica que ese complemento sea malicioso ni que nuestro código sea automáticamente más seguro.

Jasync debe ofrecer una experiencia similar a un servicio personal de sincronización: conservar Obsidian original, sin modificarlo ni crear otra aplicación, y disponer de las mismas notas en iPhone, macOS y Windows. Android y Linux son objetivos de compatibilidad secundaria, no plataformas certificadas inicialmente. Debe funcionar con archivos locales, sin conexión, sin suscripción obligatoria a Obsidian Sync y sin enviar notas a GitHub u otros servicios. Los costos de infraestructura, dominio o almacenamiento siguen siendo responsabilidad del operador.

### Experiencia deseada

1. El usuario escribe en su Mac; el complemento envía los cambios al servidor.
2. Apaga la Mac; el servidor conserva las revisiones confirmadas.
3. Abre Obsidian en el iPhone, posiblemente fuera de casa: el complemento consulta el servidor automáticamente y aplica los cambios pendientes.
4. Edita sin conexión: las notas quedan en el dispositivo y se sincronizan al recuperar conexión o volver a abrir la aplicación.
5. En la Mac vuelve a encontrar las modificaciones sin intervención manual.

No se necesita mantener abiertos todos los dispositivos. El servidor sí debe estar disponible. iOS puede suspender Obsidian: no se promete actualización antes de abrirlo ni envío garantizado si se cierra inmediatamente después de editar. Mostrar claramente qué cambios siguen pendientes y cuándo fueron confirmados. Las notas locales deben seguir accesibles durante una caída del servicio.

## 3. Investigación y decisiones fundamentadas

| Tema | Evidencia documental | Consecuencia para Jasync |
|---|---|---|
| Complementos | La plantilla y API oficiales de Obsidian permiten compilar TypeScript a JavaScript e instalar localmente los artefactos [1–3]. | Usar API pública, complemento privado y `isDesktopOnly: false`. No se necesita una app iOS nueva ni una licencia de desarrollador Apple para este enfoque. |
| Móvil | Obsidian advierte que las APIs de Node/Electron no están disponibles en móvil; ofrece herramientas de depuración [2]. | Sin `fs`, `path`, `Buffer`, Electron ni dependencias de Node en el runtime. Validar el procedimiento de instalación y las APIs en iPhone real. |
| Ciclo de vida | Apple documenta la suspensión de aplicaciones en segundo plano [4]. | Sincronizar al cargar, regresar a primer plano y reconectar; no depender de ejecución permanente. |
| Conflictos | Obsidian Sync documenta fusión de Markdown y copias de conflicto [5]. | Implementar un diseño propio, conservador, que preserve versiones; no usar sobrescritura silenciosa por fecha. |
| Go | Concurrencia integrada, biblioteca HTTP, compilación y detector de carreras [6–8]. | Servicio ligero sin framework web completo; usar pruebas de concurrencia y transacciones. |
| Cifrado | OWASP recomienda cifrado autenticado y gestión de claves; Argon2id está especificado en RFC 9106 [9–11]. | AES-256-GCM cliente, derivación robusta y gestión explícita de claves; no inventar primitivas criptográficas. |
| APIs criptográficas | Web Crypto requiere contextos seguros en los entornos que lo soportan [12]. | Probar su disponibilidad en Obsidian móvil y escritorio; elegir biblioteca compatible si es necesario, nunca degradar a texto plano. |

**Por qué Go y no Python:** Python con FastAPI/asyncio sería viable y suficientemente rápido para pocos dispositivos. Go se elige por su modelo de concurrencia, tipado estático, binario compilado, biblioteca estándar y operación sencilla de un servicio permanente. No existe un benchmark propio todavía ni una garantía de menor consumo o mayor seguridad; medir cuando haya una implementación. TypeScript es para el complemento, no Go. Registrar esta decisión como ADR-001.

## 4. Alcance y prioridades

| ID | Requisito de lanzamiento inicial (MVP seguro) |
|---|---|
| RF-01 | Crear y vincular una bóveda personal y varios dispositivos con autenticación individual. |
| RF-02 | Sincronización automática al abrir, volver a primer plano, detectar cambios y recuperar conectividad. |
| RF-03 | Notificación casi en tiempo real mientras la aplicación está activa; recuperación de eventos perdidos mediante REST. |
| RF-04 | Sincronizar creación, edición, renombrado, movimiento y eliminación de notas, adjuntos y carpetas (incluidas vacías si la API lo permite; si no, documentar limitación). |
| RF-05 | Mantener trabajo offline y cola durable, reintentos e idempotencia tras reinicios. |
| RF-06 | Detectar conflictos concurrentes, conservar versiones y permitir resolución explícita. |
| RF-07 | Cifrado de extremo a extremo de contenidos y nombres/rutas, autenticación, revocación y recuperación de claves. |
| RF-08 | Historial y restauración de revisiones y archivos eliminados. |
| RF-09 | Configuración sencilla, estado real de sincronización, diagnóstico sin datos sensibles y sincronización manual. |
| RF-10 | Docker reproducible, copia de seguridad, restauración y actualización documentadas. |
| RF-11 | Git/GitHub desde el inicio, CI y paquete instalable privado. |
| RF-12 | Vinculación por código de un solo uso; QR como opción de comodidad si es compatible en móvil, con alternativa manual. |
| RF-13 | Varias personas en un mismo servidor: cada persona dispone de una bóveda privada independiente, credenciales de dispositivos y clave de recuperación propias; el alta, vinculación, administración, recuperación y baja deben mantener aislados sus datos y no afectar a otras personas. |

**Alcance ampliado por el usuario:** varias personas deben poder usar el mismo servidor con una bóveda privada independiente para cada una. El modelo concreto de identidad y el método de alta deben diseñarse e implementarse sin asumir que una invitación de dispositivo equivale a una cuenta de persona.

**Fuera del alcance por ahora:** edición colaborativa carácter por carácter, compartir una misma bóveda entre personas, panel web de notas, múltiples bóvedas en una misma cuenta desde la UI, sincronización de ajustes/complementos, modo GitHub como almacenamiento de notas, integraciones Jira/GitHub de contenido y app móvil propia. No se requiere multitenancy comercial. GitHub y Jira podrán integrarse después; no son parte del motor actual. No usar datos clínicos ni contraseñas en el piloto.

## 5. Arquitectura

```mermaid
flowchart TD
    A[Obsidian Mac / Jasync] <-->|HTTPS REST + WSS| P[Caddy o proxy existente]
    B[Obsidian iPhone / Jasync] <-->|HTTPS REST + WSS| P
    C[Obsidian Windows / Jasync] <-->|HTTPS REST + WSS| P
    P <--> G[API Go / motor de sincronizacion]
    G <--> D[(PostgreSQL: revisiones cifradas)]
    D --> R[Respaldos independientes]
```

| Componente | Elección |
|---|---|
| Plugin | TypeScript, API oficial Obsidian, esbuild, npm, ESLint, Vitest. |
| Backend | Go, `net/http`, `context`, `encoding/json`, `testing`. |
| PostgreSQL | `pgx` y migraciones SQL versionadas; transacciones explícitas. |
| WebSocket | Biblioteca mantenida, preferentemente `github.com/coder/websocket`; validar licencia, versión y seguridad. |
| Almacenamiento | PostgreSQL `bytea` para payloads cifrados limitados durante el MVP. Sin S3/MinIO inicialmente. |
| Transporte | HTTPS REST; WSS solo para notificar cambios. |
| Proxy | Caddy opcional; integración con proxy existente sin ocupar puertos ajenos. |
| Operación | Docker Compose, volúmenes dedicados, respaldos y restauración. |
| Desarrollo | Git, GitHub privado, GitHub Actions, versiones semánticas. |

Usar monolito modular, una instancia inicial de API y PostgreSQL. Sin Redis, Kubernetes, Celery ni microservicios adicionales. Notificar solamente después de una transacción confirmada; no usar memoria del servidor como fuente de verdad. El cliente es propietario de las claves y del contenido descifrado. El servidor administra autorización, orden, almacenamiento y revisiones opacas. No incluir dependencias de IA ni telemetría.

## 6. Complemento de Obsidian

### 6.1 API y ciclo de vida

- `manifest.json`: ID estable `jasync`, nombre `Jasync`, `isDesktopOnly: false`, versión y `minAppVersion` determinada tras comprobar las APIs. Partir de la plantilla oficial, con atribución/licencia correspondiente.
- Implementar `Plugin.onload()` / `onunload()`; arrancar después de que la bóveda esté disponible (`workspace.onLayoutReady` u otra API pública aplicable). Registrar eventos y temporizadores con limpieza automática; cerrar WebSocket, cancelar peticiones y persistir estado al descargar cuando sea posible.
- Detectar `vault` create/modify/delete/rename, con filtros para archivos temporales y cambios provocados por la propia sincronización. Usar API pública `Vault`, `FileManager` y adaptador portable; no acceder al sistema de archivos global ni asumir `FileSystemAdapter`. Evaluar `Vault.process()` para texto, API binaria para adjuntos y `Vault.configDir` para configuración.
- Probar `visibilitychange`, foco, eventos de conectividad y arranque en iOS. No asumir que todos se emiten. Añadir reconciliación periódica mientras esté activo y una reconciliación completa al arrancar como respaldo.
- Evaluar `requestUrl` para HTTPS y WebSocket estándar para WSS; no depender de encabezados arbitrarios de autenticación en el constructor WebSocket del navegador. Usar ticket breve de un solo uso obtenido por REST o autenticar el primer mensaje con plazo corto; no poner tokens de larga vida en URL. Comprobar CORS/TLS/compatibilidad real; nunca desactivar verificación TLS.
- Agrupar cambios con debounce inicial de 1–2 s (configurable), sin depender de timers para durabilidad. Persistir o reconstruir cambios a partir del contenido local y del último estado confirmado. Una sincronización activa por bóveda; repetir si llegan cambios durante el ciclo.
- Excluir por defecto `Vault.configDir`, `.git`, metadatos del SO, estado propio, archivos temporales y patrones definidos por el usuario; nunca replicar tokens, claves ni configuración de otros plugins. Validar rutas de destino, Unicode, traversal, nombres reservados de Windows y colisiones por mayúsculas/minúsculas; conservar y reportar los casos incompatibles.

### 6.2 Configuración y UX

Pantalla de configuración con URL HTTPS, nombre del dispositivo, vincular/desvincular, estado de bloqueo de la clave, sincronizar al abrir, sincronización continua, intervalo de envío, exclusiones, cuota/tamaño y diagnóstico exportable con redacción. Estados: sin vincular, bloqueado, buscando cambios, enviando, descargando, sincronizado, offline con N pendientes, conflicto y error. Mostrar última confirmación de servidor; no declarar sincronizado si existen operaciones pendientes, cursor desactualizado o errores. Comandos: sincronizar ahora, pausar/reanudar, revisar conflictos, historial, restaurar y gestionar dispositivos. El estado debe seguir siendo accesible en móvil, sin depender de la barra de estado de escritorio.

### 6.3 Instalación privada

Distribuir `main.js`, `manifest.json` y `styles.css` (si aplica) con checksums en GitHub Releases. Instalación manual en el directorio de configuración de la bóveda, normalmente `.obsidian/plugins/jasync/`, y habilitación en Complementos de la comunidad. No requiere publicar en el catálogo. En iPhone comprobar transferencia por Archivos u otro método local y acceso a directorios ocultos; documentar pasos reproducibles con versión de iOS/Obsidian. No obligar a instalar BRAT ni LiveSync. La instalación/actualización privada no es automática inicialmente. Usar una bóveda local de prueba, sin iCloud u otro sincronizador simultáneo sobre ella.

## 7. Motor de sincronización y protocolo

### 7.1 Modelo de persistencia propuesto

- `vaults`: UUID, propietario, versión de protocolo, contador/cursor monotónico, cuotas, configuración de retención y época criptográfica activa.
- `devices`: UUID, vault_id, nombre no sensible opcional, hash de token, alta, último acceso, revocación. Administrador personal con CLI protegida para bootstrap, emisión de invitaciones y revocación.
- `files`: UUID estable por archivo/carpeta, vault_id, revisión actual, estado tombstone, identificador opaco de ruta si se necesita unicidad (HMAC con clave derivada separada; documentar fuga de igualdad). Nunca ruta legible en servidor.
- `revisions`: IDs, archivo, revisión padre, operación, dispositivo, ciphertext, nonce, metadatos de algoritmo/época, tamaño, fecha del servidor y cursor. Inmutables. El cliente guarda nombre, ruta y contenido dentro de un sobre cifrado.
- `operations`: vault_id + operation_id únicos, huella del request y resultado previo; repetir el mismo ID y payload devuelve el mismo resultado, reutilizar ID con payload distinto se rechaza.
- `changes`: log ordenado por bóveda, cursor, revisión y tipo de cambio mínimo. Índices y claves foráneas por alcance. No confiar en hora de cliente para ordenar conflictos.
- `pairing_codes`: hashes, ámbito, expiración, consumo único. Claves envueltas opcionales solo como material cifrado, nunca clave en claro.

Cliente: índice local de file_id/ruta/revisión/hash local, último cursor aplicado, cola durable, contenido base necesario para merge y diario de aplicación. Guardar estado en espacio excluido de sync; cifrar datos sensibles y limitar su tamaño. El formato de estado debe ser versionado y recuperable; no asumir transacciones atómicas entre filesystem y preferencias. Ante fallo de escritura, repetir reconciliación, no borrar archivos ni adelantar cursor.

### 7.2 REST y notificaciones (contrato inicial)

Definir OpenAPI versionado en `docs/api/openapi.yaml`. Nombres de endpoints orientativos; Codex puede ajustarlos con ADR y pruebas.

| Método / ruta | Uso |
|---|---|
| GET `/healthz`, `/readyz` | Vida y preparación, sin información sensible. |
| POST `/v1/pair/redeem` | Consumir invitación y obtener credencial de dispositivo. |
| GET `/v1/vaults/{id}/snapshot` | Inventario consistente paginado y cursor de corte inicial. |
| GET `/v1/vaults/{id}/changes?after=...` | Cambios confirmados en orden, paginación y siguiente cursor. |
| POST `/v1/vaults/{id}/operations` | Aplicar operación cifrada con ID idempotente y revisión base. |
| GET `/v1/vaults/{id}/files/{fileId}/revisions` | Historial paginado. |
| GET `/v1/vaults/{id}/revisions/{revId}` | Descargar revisión cifrada. |
| POST `/v1/vaults/{id}/ws-ticket` | Emitir ticket efímero para notificaciones. |
| GET `/v1/vaults/{id}/events` | WebSocket: señal de cambios, no fuente de verdad. |
| GET / DELETE `/v1/devices/{id}` (y listado) | Administrar dispositivos con permisos apropiados. |

Todas las rutas de datos requieren autenticación y comprobación de autorización por bóveda, archivo y revisión. Definir errores tipados, por ejemplo 401/403, 409 para revisión conflictiva, 413 para límite, 429 para cuota/ritmo y 503 para indisponibilidad. Si se elige `If-Match`, respetar semántica 412; no mezclar contratos. Versionar protocolo y formato de cifrado, rechazar versiones desconocidas con mensaje accionable. Nunca aceptar cliente como fuente de identidad/autorización.

### 7.3 Escrituras y orden

Cada operación incluye `operation_id`, `file_id`, `base_revision`, tipo, sobre cifrado y versión de protocolo. Para crear, base nula; para modificar, mover, eliminar o restaurar, base explícita. Adquirir lock transaccional por bóveda (suficiente para uso personal), validar revisión y operación, almacenar revisión y actualizar puntero/contador/log en la misma transacción. Confirmar antes de responder y publicar señal. No usar secuencias SQL independientes como cursor sin garantizar orden de commit: podrían omitirse cambios tardíos. Preferir contador por bóveda bajo lock y snapshot consistente con su cursor de corte. Asegurar límites de transacción, paginación consistente y pruebas con dos escritores. Revocación y escrituras deben tener una semántica definida para peticiones en vuelo.

### 7.4 Ciclo cliente y reconciliación

1. Cargar estado durable, desbloquear clave, identificar modificaciones locales respecto a la última base confirmada y encolarlas. No comparar exclusivamente mtime.
2. Obtener snapshot en alta inicial o recuperar cambios desde el cursor confirmado; si el historial incremental fue compactado, ejecutar reconciliación completa sin borrar cambios locales.
3. Descargar revisiones necesarias, verificar autenticidad, validar rutas y comparar base/local/remoto. No sobrescribir archivos cambiados durante la descarga; releer justo antes de aplicar. Persistir diario de aplicación antes de mutar archivos.
4. Resolver diferencias (ver sección 8); actualizar índice y cursor solo después de aplicar o conservar duraderamente el cambio/conflicto. Si hay un hueco o error, detener avance y reintentar.
5. Enviar cola idempotente con base correcta. Si hay conflicto, descargar revisión actual y resolver, no repetir ciegamente. Confirmar localmente solo tras ACK duradero. Si se pierde ACK, repetir misma operación y mismos bytes cifrados. Si hubo edición nueva, encolar nueva operación, no descartarla.
6. Volver a leer cambios hasta convergencia, con lotes limitados y backoff exponencial con jitter. WebSocket, foco y conectividad disparan nuevos ciclos; si WSS falla, polling configurable (p. ej. 15–30 s) y reconciliación al reconectar.

La primera vinculación debe distinguir bóveda local vacía (descargar), servidor vacío (subir tras confirmar) y ambos con contenido (mostrar resumen y reconciliar sin sobrescrituras). No interpretar ausencia local durante arranque incompleto como eliminación. Un borrado se representa explícitamente con tombstone; un renombrado preserva ID cuando el evento es fiable, en caso ambiguo conservar datos. Las operaciones sobre carpetas y descendientes deben manejarse sin pérdida ante fallos parciales, con diario y reconciliación. Mantener exclusiones consistentes entre dispositivos y no convertir una exclusión nueva en borrado remoto.

## 8. Conflictos, historial y recuperación

Política inicial: **nunca last-write-wins silencioso**. Si las dos ramas tienen cambios, conservar las dos variantes. Para Markdown UTF-8, fusión de tres vías con base común mediante biblioteca mantenida solo si cambios no solapados y resultado verificable; si no hay base o hay duda, crear copia de conflicto. Los binarios, archivos grandes, colisiones de rutas, renombrados incompatibles y delete-vs-edit deben preservar las variantes sin fusionar. Para el primer incremento se permite utilizar exclusivamente copias de conflicto (más conservador); introducir fusión automática después de pruebas específicas, sin bloquear la entrega del esqueleto.

Las copias deben tener identificadores y nombres deterministas/portables para evitar duplicación infinita entre clientes. Informar al usuario y permitir resolver explícitamente. Una restauración crea una nueva revisión y mantiene el historial. No borrar tombstones prematuramente: dispositivos offline podrían resucitar archivos. Definir retención configurable (propuesta 90 días de revisiones eliminadas; sin purga automática durante el piloto); política de clientes antiguos y snapshot tras compactación. La sincronización no reemplaza un respaldo. Probar restaurar en una base nueva y descifrar desde un cliente con clave recuperada.

## 9. Seguridad y privacidad (bloqueante para uso real)

### 9.1 Amenazas y límites

Proteger contra robo de base/backup, interceptación, accesos no autorizados, replay accidental/malicioso, dependencias comprometidas, traversal y pérdida de dispositivo. Un cliente comprometido, otros plugins maliciosos o un atacante con la clave desbloqueada pueden leer notas locales; Obsidian almacena archivos legibles en el dispositivo. Un servidor malicioso puede negar servicio, ocultar o revertir datos; no afirmar protección completa frente a rollback/fork activo sin un diseño auditado. Se filtran metadatos operativos como tamaños, frecuencia, cantidad, IDs y tiempos; documentarlo. No certificar cumplimiento hospitalario.

### 9.2 Cifrado y claves

- AES-256-GCM con etiqueta de 128 bits, nonces de 96 bits de CSPRNG y política documentada de unicidad/límite de uso por clave entre dispositivos. Preferir claves de cifrado por dispositivo/época derivadas con HKDF con separación de dominios, UUID y contador o nonce seguro según diseño revisado; nunca reutilizar nonce con la misma clave. Reintento transmite ciphertext original. Usar biblioteca mantenida o Web Crypto comprobado en iOS; no implementar primitivas propias.
- Generar clave maestra de bóveda aleatoria de 256 bits en cliente. Derivar KEK desde frase de recuperación con Argon2id, salt aleatorio de al menos 16 bytes, parámetros versionados y calibrados en iPhone real (RFC 9106 ofrece perfil de 64 MiB, 3 pasadas como punto de evaluación; no reducir arbitrariamente). Envolver clave maestra con cifrado autenticado. Separar claves de contenido, rutas y autenticación; no usar token servidor como clave de cifrado.
- Formato de sobre versionado: algoritmo, key_id/época, nonce, ciphertext/tag, AAD canónica y metadatos estrictamente necesarios. AAD vincula bóveda, archivo, operación, base y tipo para evitar sustituciones entre contextos. Verificar autenticidad antes de aplicar cualquier contenido o ruta; fallo => conservar archivos locales, alertar y no adelantar cursor. Cifrar nombres/rutas, incluidos adjuntos; no enviar hashes de texto plano al servidor.
- Vinculación: invitación corta de servidor (un solo uso, expiración propuesta 10 min, rate limit), más entrega independiente de clave/frase de recuperación por canal controlado por usuario. QR puede llevar invitación y URL, nunca clave en claro ni token de larga vida en URL. No imprimir secretos ni persistirlos en logs. Documentar recuperación tras perder todos los dispositivos; sin frase/clave de recuperación no hay recuperación de contenido. No prometer revocación retroactiva de copias ya descargadas.
- Almacenamiento local: comprobar si existe mecanismo seguro multiplataforma accesible desde la API pública; no asumir Keychain en iOS. Por defecto guardar solo clave envuelta y solicitar desbloqueo al reiniciar cuando no haya almacén seguro. Para experiencia automática al abrir, permitir almacenamiento seguro de clave únicamente donde se demuestre; no persistir clave maestra ni contraseña en claro para conseguir comodidad. Documentar este compromiso y validar tiempos. Tokens de dispositivo separados; rotación y revocación, protección de almacenamiento según capacidades reales de plataforma.
- Rotación de claves con versión de época, nueva distribución a dispositivos autorizados y proceso documentado de recifrado/retención. Revocar acceso servidor inmediatamente, invalidar sesiones/tickets, explicar que un dispositivo que ya conocía la clave conserva acceso a versiones anteriores. Probar rotación y recuperación antes de lanzamiento; no destruir claves necesarias para historial sin confirmación.

### 9.3 Backend y operación

Tokens aleatorios de alta entropía por dispositivo, hash en servidor, comparación segura, permisos mínimos y autenticación del operador separada. TLS válido obligatorio fuera de desarrollo. Red privada/VPN preferida para instalación personal si disponible; alternativa HTTPS pública con autenticación, límites y firewall. PostgreSQL y API interna sin exposición pública; no instalar agentes de red ni Cloudflare automáticamente. No desactivar certificados ni abrir CORS indiscriminadamente. Validar entradas, límites de payload/cantidad, consultas parametrizadas, rate limiting, timeouts, control de origen WSS cuando aplique y cancelación de recursos. Logs estructurados sin contenido, nombres de archivos, secretos o cuerpos; sin telemetría externa. Dependencias fijadas, análisis de vulnerabilidades, revisión de licencias y secretos. Actualizaciones manuales revisadas y artefactos verificables; no ejecutar código remoto dinámico.

## 10. Rendimiento y límites iniciales

Valores propuestos de configuración, no resultados medidos: 1 bóveda personal, 2–5 dispositivos, 10 000 archivos, hasta 25 MiB por archivo y cuota total inicial 2 GiB (ajustables por operador, revisar impacto del historial). No cargar toda la bóveda ni archivos grandes simultáneamente en memoria móvil; paginar y limitar concurrencia, usar descarga individual. Probar adjuntos, límites y memoria; rechazar de manera visible sin truncar. Objetivo de prueba: nota pequeña visible en otro dispositivo activo en <=5 s bajo red estable; al abrir, iniciar sync en <=2 s tras inicialización/desbloqueo y recuperar cambios pequeños en <=10 s. No garantizar tiempos con red lenta, bóveda grande o app suspendida. Registrar p50/p95 de pruebas, condiciones y consumo de memoria/CPU; no inventar benchmarks.

## 11. Repositorio, Git y GitHub

```text
jasync/
├── .github/workflows/       # ci, release, seguridad
├── plugin/
│   ├── src/                # lifecycle, settings, sync, crypto, transport, storage, ui
│   ├── tests/
│   ├── manifest.json
│   ├── versions.json
│   ├── package.json
│   ├── package-lock.json
│   └── esbuild.config.mjs
├── server/
│   ├── cmd/jasync/        # serve, administración/CLI
│   ├── internal/          # auth, httpapi, sync, storage, config
│   ├── migrations/
│   ├── go.mod
│   └── go.sum
├── docker/                 # Dockerfile, Caddyfile, backup
├── docs/                   # arquitectura, API, ADR, instalación, amenazas, pruebas
├── scripts/                # instalación local, backup, restore, verificación
├── tests/integration/      # clientes simulados, fixtures sintéticos
├── compose.yaml
├── compose.dev.yaml        # opcional, solo desarrollo local
├── .env.example
├── .gitignore
├── .dockerignore
├── .editorconfig
├── README.md
├── AGENTS.md
├── SECURITY.md
├── CHANGELOG.md
└── Makefile                # o scripts equivalentes multiplataforma
```

Inicializar `git init -b main` cuando no exista repositorio. Primer commit de estructura/documentación y configuración; commits pequeños y verificables, ramas `feature/*`, `fix/*`. Usar `git status` antes de cambios. Configurar remoto privado con `gh repo create` o `git remote add origin` **solo** si el propietario y autorización están confirmados; si faltan, dejar Git local funcional y explicar el comando pendiente. No modificar configuración global de Git ni asumir organización de trabajo. No hacer push forzado, no sobreescribir remotos, no hacer auto-merge ni despliegue real. Protección de main y checks requeridos cuando el plan de GitHub lo permita.

`.gitignore`: `.env` real, secretos, claves, tokens, datos/volúmenes, bóvedas, respaldos, `node_modules`, `dist`, binarios y archivos IDE locales; permitir `.env.example`, lockfiles y configuración de ejemplo. Mantener código fuente, no notas. Versionado semántico; usar tags `0.1.0` sin prefijo si se sigue convención de la plantilla Obsidian (en conversación se propuso `v0.1.0`; elegir una convención consistente y registrar la decisión). `manifest`, paquete y tag alineados. Mantener privacidad del repo y revisar permisos de Actions/Releases. Licencia de proyecto pendiente de propietario; preservar avisos de dependencias/plantilla, no imponer licencia pública.

CI en pull requests y main: `gofmt`/`go vet`, `go test ./...`, `go test -race ./...`, `govulncheck`, `npm ci`, typecheck, lint, Vitest, build, validación Compose y pruebas de integración con PostgreSQL; análisis de dependencias/secretos e imágenes según herramienta disponible. Acciones fijadas a SHA revisado, permisos mínimos, sin secrets en PR no confiables. Release manual/tag autorizado: compilar plugin, generar checksums, adjuntar artefactos privados; imagen Docker opcional en GHCR privado (no indispensable). No desplegar automáticamente a producción. Seleccionar versiones estables soportadas al iniciar y fijarlas en lockfiles/imagenes, sin usar `latest`; registrar versiones verificadas.

## 12. Docker y despliegue

Entregar `compose.yaml` completo, funcional en Linux, con `name: jasync` (o `-p jasync` explícito), sin `container_name` global, red y volumen PostgreSQL exclusivos del proyecto. Servicios: `db`, migraciones controladas, `api`; Caddy como perfil opcional, backup mediante script o perfil separado. Dockerfile Go multi-stage, usuario no root, imagen runtime mínima con CA y healthchecks; DB persistente; `restart` apropiado, readiness, shutdown ordenado y migraciones idempotentes. Limitar privilegios y recursos, no montar socket Docker ni directorios del host innecesarios. No publicar DB. API por defecto en `127.0.0.1:PUERTO_LIBRE` configurable (propuesta 8787) o solo red Docker; Caddy no debe ocupar 80/443 de otros proyectos sin consentimiento. Preferir integración con proxy ya instalado y TLS; si se usa perfil Caddy independiente, documentar DNS, certificados y puertos. Red privada opcional no obligatoria.

`.env.example` solo variables no secretas y nombres de secretos; generar credenciales con CSPRNG, preferir archivos de secretos con permisos restrictivos y soportar `_FILE`, sin valores débiles por defecto. El README debe indicar cómo inicializar, migrar, vincular primer dispositivo, actualizar, respaldar, restaurar y desinstalar. Ejemplo de flujo esperado (Codex implementará los comandos exactos):

```bash
git clone <URL-PRIVADA-AUTORIZADA>
cd jasync
cp .env.example .env
# Generar secretos y revisar puerto / proxy segun README.
docker compose -p jasync config --quiet
docker compose -p jasync up -d --build
docker compose -p jasync ps
curl http://127.0.0.1:8787/healthz
```

Backup automatizable con `pg_dump` en formato adecuado, almacenamiento fuera del volumen principal, retención y permisos, sin claves en backup servidor. Script de restauración ensayado en instancia aislada; verificar conteos, revisiones y descifrado con cliente de prueba. Documentar backup de clave de recuperación independiente y actualización con respaldo previo y política de rollback compatible con migraciones. Para detener, `docker compose -p jasync down` sin `-v`; eliminación irreversible solo tras copia, inspección de recursos y autorización. No usar `docker system prune` ni comandos que afecten otros proyectos. El proyecto debe coexistir con otros Docker del host.

## 13. Plan de implementación para Codex

Ejecutar las fases en orden, con código funcional y pruebas en cada una. Si existe un bloqueo real, dejarlo documentado con comandos, evidencia y siguiente acción concreta; continuar con partes independientes. No saltar las condiciones de seguridad para simular que se terminó el producto.

| Fase | Entregable verificable |
|---|---|
| 0. Bootstrap | Git local, estructura, README, AGENTS, SECURITY, ADRs, versiones fijadas, Compose, CI y entorno de pruebas. |
| 1. Prueba vertical | API Go + migraciones + PostgreSQL + plugin mínimo instalable; prueba de dos clientes sintéticos intercambiando una revisión cifrada. PoC de API móvil, transporte, almacenamiento y criptografía. |
| 2. Motor durable | Autorización, alta/vinculación, revisiones, snapshots, log/cursor, idempotencia, cola durable, recuperación de reinicio, reconciliación y notificaciones. |
| 3. Archivos y conflictos | Markdown, adjuntos, movimientos, borrados, carpetas, copias de conflicto, historial, restauración y, después, merge conservador si está probado. |
| 4. Experiencia y seguridad | UI de estado, gestión de dispositivos, recuperación/rotación, invitaciones y QR opcional, límites, auditoría de amenazas y pruebas de abuso. |
| 5. Distribución y operación | Releases privados, instalación manual en Mac/Windows/iPhone, Docker en host de prueba, backup/restore, documentación y resultados reales. |

La fase 1 debe probar el mayor riesgo móvil cuanto antes: plugin mínimo con `isDesktopOnly: false`, lectura/escritura de un archivo de prueba, conexión HTTPS/WSS, reanudación y cifrado/descifrado. Codex puede automatizar simulación de clientes y pruebas de navegador; el propietario debe participar únicamente para la prueba final en su dispositivo físico si no existe acceso a hardware. No detener todo el desarrollo por esa dependencia; marcar compatibilidad como provisional.

## 14. Pruebas y criterios de aceptación

Diseñar pruebas que cubran riesgos y procesos, no detalles cosméticos ni comportamiento del framework. Antes de crear una prueba nueva, buscar las existentes, ampliar o parametrizar si corresponde. Usar archivos sintéticos y bases efímeras; ejecutar integración contra PostgreSQL real, no sustituir por SQLite si oculta semántica de concurrencia. Usar fixtures de vectores criptográficos y adaptador de bóveda simulado; separar tests unitarios, integración, E2E y manuales. No contar como E2E real una simulación que no ejecuta Obsidian.

| ID | Escenario | Criterio de aceptación |
|---|---|---|
| AC-01 | Alta limpia y descarga inicial | Dos clientes convergen en contenido y rutas; el segundo recupera notas sin el primero conectado. |
| AC-02 | Primer plano | Al abrir o reanudar app, recupera pendientes sin pulsar sincronizar; si la clave está bloqueada, solicita desbloqueo y reanuda. |
| AC-03 | En vivo | Una nota pequeña enviada y confirmada aparece en otro cliente activo dentro del objetivo de prueba bajo red estable. |
| AC-04 | Offline + reinicio | Editar, cerrar/forzar cierre, abrir offline y luego reconectar conserva modificaciones; no depende de memoria ni timers. |
| AC-05 | ACK perdido | Reenviar operación idéntica no genera segunda revisión ni pierde una edición posterior. |
| AC-06 | Escrituras simultáneas | Dos clientes con misma base no sobrescriben silenciosamente; ambas variantes recuperables, copia o merge válido. |
| AC-07 | Cursor concurrente | Dos commits paralelos, paginación, fallo y reconexión no omiten ni duplican efectos; probar commit invertido y snapshot concurrente. |
| AC-08 | Borrado/edición y renombrado | No resucita silenciosamente ni pierde variantes; IDs/rutas coherentes y conflictos visibles. |
| AC-09 | Cambios remotos | La aplicación de una revisión no provoca ciclos de reenvío; una edición humana simultánea sí se detecta. |
| AC-10 | Archivos binarios | Imagen/PDF de prueba llega byte por byte; límite de tamaño y memoria se manejan sin truncar. |
| AC-11 | Fallo local | Disco lleno, falta de permisos, app terminada a mitad de aplicación y diario dañado no adelantan cursor ni eliminan archivos. |
| AC-12 | Integridad criptográfica | Payload, nonce, AAD o tag adulterados, clave incorrecta y contexto incorrecto se rechazan; archivos locales intactos. |
| AC-13 | Privacidad | Captura de tráfico/API, DB y backup no contienen texto, nombres/rutas, claves ni tokens en claro; verificar logs y estado local. |
| AC-14 | Autorización | Token inválido/revocado, acceso cruzado entre bóvedas y ticket expirado son rechazados; revocación cierra notificaciones según política. |
| AC-15 | Recuperación | Restaurar versión/borrado genera nueva revisión; reinstalar con frase de recuperación recupera contenido; sin ella no se descifra. |
| AC-16 | Rotación | Nuevo material criptográfico funciona en dispositivos autorizados; cliente revocado no obtiene nuevas revisiones/clave. |
| AC-17 | Docker | Levantar desde checkout limpio con secretos nuevos; reiniciar y actualizar conserva datos. API/DB no publican puertos no previstos. |
| AC-18 | Backup | Restaurar dump en otro proyecto Compose aislado y comprobar descifrado y revisiones. |
| AC-19 | Seguridad de rutas | Rechazar traversal, rutas absolutas, symlinks fuera de bóveda, colisiones Unicode/case y nombres inválidos sin perder datos. |
| AC-20 | Git/CI | Git inicializado, lockfiles, workflows pasan, artefactos compilados y checksums; no hay secretos, notas ni datos en commits. |
| AC-21 | iOS físico | Instalar complemento propio en bóveda local, abrir/reanudar, bloquear pantalla, alternar Wi-Fi/datos, forzar cierre y reconectar; registrar versión y resultado. |
| AC-22 | Mac y Windows | Instalación y actualización manual, archivos válidos, reconexión, funcionamiento con configuración portable. |
| AC-23 | Coexistencia Docker | Nombre de proyecto exclusivo; verificar que stop/down sin volúmenes no afecta otros servicios; prueba en entorno desechable. |
| AC-24 | Estado visible | Offline, bloqueo de clave, conflicto, error y confirmación se distinguen; nunca mostrar sincronizado antes de aplicar y confirmar. |
| AC-25 | Aislamiento entre personas | Con al menos dos personas y bóvedas ficticias en el mismo servidor, cada una vincula varios dispositivos con su propia clave. Sus credenciales, invitaciones, historial, snapshots, operaciones, notificaciones y recuperación no permiten consultar ni modificar la bóveda ajena; probar accesos cruzados, revocación y errores. |
| AC-26 | Administración de personas | Crear, identificar, vincular, recuperar y dar de baja una persona o sus dispositivos mediante un flujo documentado y comprobado; conservar o eliminar sus datos solo según una decisión explícita y verificable, sin interrumpir ni alterar otras bóvedas. |

**Matriz manual mínima en iPhone y Mac:** alta inicial; edición cruzada en línea; cierre de la app durante debounce; suspensión larga; cambio de red; ambos offline editando misma nota; adjunto; renombrado y borrado; restaurar; clave errónea; revocar dispositivo; actualizar complemento. Usar bóveda vacía de prueba y guardar resultados, incluyendo fallos. Windows es objetivo de lanzamiento y debe validarse o declararse pendiente.

### Condiciones para declarar una versión lista

- [ ] Pruebas automatizadas pasan, con comandos y resultados reproducibles.
- [ ] No hay pérdida silenciosa en escenarios de conflicto, desconexión, reinicio o error de escritura cubiertos.
- [ ] Auditoría del diseño criptográfico y de dependencias; sin defectos críticos conocidos sin resolver. La revisión interna no equivale a certificación independiente.
- [ ] Instalación real y prueba bidireccional en iPhone y escritorio, con restricciones documentadas.
- [ ] Docker y recuperación probados en entorno aislado; no hay credenciales por defecto ni servicios expuestos inadvertidamente.
- [ ] Documentación de recuperación de claves, límites, exclusiones, historial y desinstalación.
- [ ] Repositorio privado creado únicamente si autorizado; Git local y CI preparados desde el inicio.
- [ ] Etiquetar `alpha`/experimental hasta cumplir estos criterios. No usar notas sensibles para probar.

## 15. Reglas de desarrollo y entrega

Incorporar en `AGENTS.md`: revisar contexto y pruebas antes de cambiar código; evitar dependencias innecesarias; nunca registrar secretos; mantener pequeñas las funciones de ciclo de vida y separar el motor de Obsidian mediante interfaces; mantener contrato API y migraciones sincronizados; documentar ADRs cuando cambie un supuesto; no implementar criptografía propia; no introducir automatismos destructivos; mantener documentación junto al código; ejecutar las pruebas pertinentes y describir qué no pudo validarse. No crear tests por cambios puramente visuales salvo riesgo funcional. No ocultar errores con catch vacío ni reemplazar funciones reales por mocks en producción.

Entregar al terminar cada incremento: archivos implementados, comandos de arranque/pruebas, resultado de CI local/remota si existe, decisiones nuevas, limitaciones y siguientes acciones. El README debe permitir a otra persona instalar el servicio desde un checkout limpio sin explicación oral. El objetivo es que el propietario pueda desplegarlo con Docker y usar el complemento original de Jasync en Obsidian.

## 16. Decisiones abiertas y límites de la investigación

| Decisión | Estado / acción |
|---|---|
| Propietario del GitHub privado y licencia del código propio | No definido. No crear repositorio público ni elegir organización por su cuenta. |
| VPS/servidor, DNS, proxy y red privada | Pendiente. Preparar Compose portable sin despliegue real; no asumir infraestructura hospitalaria. |
| Versiones exactas de Go, Node, PostgreSQL, Caddy y Obsidian mínimo | Seleccionar versiones soportadas, verificar compatibilidad y fijarlas al crear el repo. |
| Acceso a APIs criptográficas/almacenamiento seguro de claves en iOS | Requiere PoC y hardware real. No se garantiza desbloqueo automático en arranque frío. |
| Eventos al volver a primer plano y procedimiento privado de instalación en iOS | Viables por diseño/documentación de plataforma, pendientes de prueba real. |
| Estrategia final de merge, historial, rotación y límites | Propuestas de este documento; formalizar ADRs, threat model y resultados de pruebas. |
| Cifrado de rutas, tokens, y QR | Requisitos de diseño con detalles propuestos; revisar seguridad y UX antes de estabilizar protocolo. |
| Rendimiento comparativo Go/Python | Decisión arquitectónica cualitativa; no se ejecutó benchmark. |

Las tecnologías y funciones principales reflejan lo acordado en la conversación. Los endpoints, modelo de persistencia, cuotas, retención, objetivos de latencia y fases son decisiones técnicas iniciales añadidas para evitar ambigüedades; Codex puede ajustarlas de forma justificada sin debilitar requisitos. Este documento no contiene código implementado, repositorio creado ni certificación de seguridad. Las pruebas documentales no sustituyen las pruebas físicas ni una auditoría del producto terminado.

## 17. Referencias técnicas

Referencias primarias y de estándares consultadas/identificadas durante la investigación. Volver a comprobar las APIs y versiones concretas contra la documentación y tipos instalados antes de programar. Las referencias son fundamento de viabilidad, no demostración de que Jasync ya funciona.

1. Obsidian — [Plantilla oficial de complemento](https://github.com/obsidianmd/obsidian-sample-plugin). Estructura, compilación, instalación local y releases.
2. Obsidian — [Mobile development](https://docs.obsidian.md/Plugins/Getting%20started/Mobile%20development). Limitaciones de Node/Electron y depuración de iOS.
3. Obsidian — [Manifest](https://github.com/obsidianmd/obsidian-developer-docs/blob/main/en/Reference/Manifest.md) y [documentación oficial](https://docs.obsidian.md/). API y compatibilidad declarada.
4. Apple — [Preparing your UI to run in the background](https://developer.apple.com/documentation/uikit/preparing-your-ui-to-run-in-the-background). Suspensión de apps.
5. Obsidian — [Troubleshoot Obsidian Sync / Conflict resolution](https://obsidian.md/help/Obsidian%2BSync/Troubleshoot%2BObsidian%2BSync). Referente funcional, no código reutilizado.
6. Go — [Effective Go](https://go.dev/doc/effective_go#concurrency). Concurrencia y diseño.
7. Go — [Data Race Detector](https://go.dev/doc/articles/race_detector). Pruebas de carrera; no sustituye pruebas de integridad transaccional.
8. Go — [net/http](https://pkg.go.dev/net/http). API HTTP estándar.
9. OWASP — [Cryptographic Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html). Cifrado autenticado, aleatoriedad y amenazas.
10. OWASP — [Key Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html). Ciclo de vida de claves.
11. IETF — [RFC 9106: Argon2](https://www.rfc-editor.org/rfc/rfc9106.html). Parámetros, perfiles y vectores de prueba.
12. MDN — [Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API). Disponibilidad y contextos seguros.
13. Obsidian — [Plugin self-critique checklist](https://docs.obsidian.md/oo/plugin). Portabilidad y buenas prácticas.
14. Referencias complementarias para implementar y verificar: [API pública de Obsidian](https://github.com/obsidianmd/obsidian-api), [RFC 9110 HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110.html), [RFC 5869 HKDF](https://www.rfc-editor.org/rfc/rfc5869), [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final), [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html), [Docker Compose project name](https://docs.docker.com/compose/how-tos/project-name/), [Docker Compose down](https://docs.docker.com/reference/cli/docker/compose/down/), [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https), [GitHub Actions security hardening](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions). Consultar específicamente durante la implementación.

---

**Acción inmediata para Codex:** iniciar fase 0 y avanzar a fase 1 con código, Docker Compose y pruebas ejecutables. No solicitar al usuario repetir decisiones ya fijadas. Solo solicitar permisos de GitHub/infraestructura o intervención física en iPhone cuando sean necesarios; dejar el resto implementado y documentado.
