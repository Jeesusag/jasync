# Pendientes integrales de Jasync

Corte: 9 de diciembre de 2026, repositorio `45891c6` antes de esta actualización documental. Esta lista reúne los pendientes conocidos para completar el alcance acordado; los detalles, evidencia histórica y límites se conservan en [requisitos](../Jasync_Requerimientos.md), [auditoría](auditoria-requisitos.md), [estado](estado.md) y [pruebas externas](pruebas-externas-pendientes.md). Una función implementada parcialmente o probada con simulaciones no equivale a aceptación. El servidor real y los complementos instalados pueden tener versiones distintas del repositorio. No usar bóvedas reales ni datos clínicos mientras las verificaciones críticas estén pendientes.

## 1. Personas, bóvedas y acceso

- Diseñar identidad y administración de personas para que varias usen un servidor, cada una con su bóveda privada, su recuperación y sus dispositivos. Decidir cómo se autentica cada persona, quién autoriza altas y bajas y cómo se identifica una bóveda sin revelar sus notas.
- Implementar alta y configuración inicial de una bóveda por persona; vincular varios dispositivos a la bóveda correcta sin compartir invitaciones ni claves con otras personas. Facilitar selección del destino y administración por un operador autorizado.
- El complemento ahora solicita el UUID esperado para nuevos intentos y usa rutas de canje y cancelación limitadas a esa bóveda; el servidor nuevo rechaza un destino diferente antes de consumir la invitación. Los diarios anteriores mantienen sus rutas originales y no tienen esa protección. Falta un flujo completo para distribuir y verificar el UUID, gestionar con seguridad un intento rechazado y administrar varias personas; el UUID no es identidad autenticada ni protege frente a un servidor malicioso.
- Implementar y documentar recuperación de acceso, pérdida de dispositivos, revocación y baja por persona; distinguir desactivar acceso, conservar datos y eliminar datos con una acción explícita. No afectar otras bóvedas ni revocar la identidad administrativa inadvertidamente.
- Existen comandos experimentales para revocar todos los dispositivos de una bóveda conservando datos y para crear una credencial nueva cuando ya no haya dispositivos activos; las herramientas LAN seleccionan explícitamente credenciales recuperadas de bóvedas adicionales. Faltan el flujo de personas y la bóveda inicial, validar recuperación criptográfica y baja en dispositivos reales, y definir una eliminación explícita y verificable. Una restauración antigua puede reactivar credenciales revocadas.
- Validar aislamiento con al menos dos personas, varias credenciales y dispositivos por persona en una misma instancia: lecturas, escrituras, historial, instantáneas, invitaciones, notificaciones, revocación y recuperación; probar credenciales cruzadas, caducadas y revocadas y cargas concurrentes. Evaluar alcance y privilegios del operador del servidor y de la base de datos sin prometer protección contra un administrador privilegiado fuera del modelo criptográfico.
- Mantener contrato API, migraciones, compatibilidad, pruebas y documentación alineados. El esquema distingue `vault_id` y dispositivos; las herramientas LAN permiten crear bóvedas adicionales y seleccionar su credencial administrativa mediante una etiqueta local. Esto no crea una identidad de persona ni completa su recuperación o baja, y debe validarse en el servidor real.

## 2. Motor, archivos y conflictos

- Completar creación y edición de notas, primera descarga, historial y restauración, colas durables y recuperación de acuses perdidos en todas las plataformas, con pruebas de interrupción reales.
- Completar creación, edición, movimiento, borrado y restauración de archivos y adjuntos; los adjuntos nuevos son experimentales y las sustituciones binarias remotas todavía requieren revisión. El ciclo prepara una copia remota automáticamente para actualizaciones incrementales admitidas, sin reemplazar el original ni avanzar el cursor; colisiones iniciales, cola concurrente y snapshots conservan sus flujos anteriores. Preservar cambios simultáneos sin asumir una comparación y escritura binaria indivisibles de Obsidian y validar en dispositivos reales.
- Completar carpetas vacías y anidadas, incluidas creación, movimiento, borrado y restauración; integrar protocolo, diarios, revisión, compatibilidad y UI antes de activar la funcionalidad experimental o su barrera.
- Resolver conflictos de edición, edición/borrado, movimientos, identidades y rutas duplicadas; mantener versiones recuperables y mostrar cómo revisarlas. El cambio de `45891c6` conserva copias ante conflictos Markdown admitidos y reintenta, pero no fusiona textos y falta probarlo en los dispositivos reales.
- Completar reconciliación de creaciones offline con rutas ya existentes, identidades duplicadas, cancelaciones, operaciones antiguas y migración segura de colas; cubrir estados interrumpidos y compatibilidad con clientes anteriores.
- Cubrir cambios durante aplicación, eventos no capturados antes del registro o con la clave bloqueada, cierres forzados, procesos o ventanas simultáneas, fallos de escritura y corrupción. La exclusión actual es dentro de un proceso y no demuestra atomicidad física ni `fsync`.
- Completar compatibilidad de rutas, Unicode, mayúsculas, nombres reservados, enlaces simbólicos y límites por bytes en cada sistema; conservar la lectura histórica y ofrecer recuperación cuando el destino no pueda crear un nombre existente.

## 3. Claves, seguridad y red

- Implementar rotación real, distribución autenticada a dispositivos autorizados, claves históricas y acceso al historial; comprobar que un dispositivo revocado no recibe claves nuevas. Diseñar pérdida de dispositivos y recuperación sin prometer retirar copias o claves ya descargadas; revisar [ADR 004](adr/004-rotacion-claves.md).
- Completar y auditar aislamiento, autorización por bóveda, revocación, privilegios de API y base, límites de tasa, cuotas, validación de entradas, control de recursos y tratamiento de secretos. Revisar privacidad de tráfico, registros y respaldos; no registrar contraseñas, códigos, claves ni notas.
- Validar TLS y confianza desde todas las plataformas, CORS y WSS autenticado con sus orígenes reales, seguridad de red, DNS interno y firewall. Resolver el intento pendiente de Android sin descartarlo y comprobar allí el certificado público actual.
- Completar negociación de protocolos y versiones, transición entre clientes y servidores, recuperación de operaciones antiguas y protección contra clientes o instancias incompatibles. Validar historias divergentes, corrupción, restauraciones antiguas y acciones de recuperación.
- Revisar dependencias y licencias, volver a ejecutar los análisis de vulnerabilidades y secretos para la versión final y obtener una auditoría independiente de seguridad e integridad. No implementar criptografía propia.

## 4. Experiencia e instalación

- Completar alta, vinculación, gestión de personas y dispositivos, recuperación, estado real, última sincronización confirmada, cola pendiente, conflictos y errores. Evitar comandos manuales para la sincronización cotidiana y ofrecer revisión explícita cuando corresponda.
- Resolver almacenamiento seguro de credenciales y desbloqueo por plataforma, sin depender de actividad continua en segundo plano móvil. Verificar qué ocurre al abrir, volver al primer plano, bloquear, suspender y reiniciar.
- Definir distribución privada o canal de publicación, licencia del proyecto y procedencia verificable de artefactos. Preparar instalación, actualización, interrupción y reversión compatibles sin sobrescribir bóvedas, diarios o credenciales. Las sumas acompañantes detectan cambios accidentales, no autentican el origen.
- Instalar y probar la versión corregida de conflictos en dispositivos reales; publicar código en GitHub no actualiza por sí solo los complementos instalados. La versión efectiva del servidor y la de cada dispositivo deben registrarse antes de ensayos o actualizaciones.

## 5. Servidor, respaldo y recuperación

- Validar despliegue reproducible en Ubuntu con servicios, volúmenes, redes y puertos aislados; preservar el Nginx y los servicios existentes. Registrar versión realmente desplegada, migraciones, configuración y compatibilidad de clientes sin recopilar secretos.
- Probar actualización y reversión seguras, reinicio de servidor y servicios, arranque automático, persistencia, migraciones, roles, salud y diagnóstico. Verificar recuperación tras caídas, apagón, falta de espacio y conexiones interrumpidas.
- Programar y comprobar respaldos protegidos, copia externa y restauración en un proyecto o servidor aislado; verificar revisiones y descifrado con claves de prueba. Documentar y ensayar recuperación ante desastres, sin sustituir ni eliminar la base activa o volúmenes ajenos.
- Revisar renovación y recarga de TLS, DNS privado, firewall y acceso real; no inferir que los servicios ajenos siguen intactos solo porque Jasync responde.

## 6. Rendimiento y capacidad

- Medir en las cinco plataformas latencia inicial e incremental, CPU, memoria, batería, red, capacidad de respuesta, adjuntos grandes, colas y bóvedas con muchos archivos y carpetas. Determinar y publicar tamaños soportados basados en resultados repetibles.
- Reducir crecimiento de escrituras y enumeraciones en descargas y colas grandes, así como el uso de memoria de adjuntos. Las mediciones actuales son sintéticas y no establecen límites móviles ni de producción.
- Validar rendimiento con desconexiones, reconexiones, múltiples usuarios y carga concurrente sin comprometer recuperación o límites de recursos.

## 7. Validaciones físicas y de aceptación

- Mac y Windows: ampliar pruebas de instalación y actualización, notas y adjuntos, movimientos, borrados, conflictos, reinicios, desconexiones, cierres forzados y recuperación; registrar versiones y resultados. Ya se observaron ediciones automáticas en ambos sentidos y una reconexión de Windows.
- iPhone: completar reapertura, cambio de red, suspensión prolongada, cierre forzado, conflictos, adjuntos y actualización; ya se observó sincronización, reanudación tras bloqueo y una reconexión. No asumir ejecución en segundo plano.
- Android: preservar y resolver el intento pendiente, validar TLS público y origen efectivo, instalar/actualizar y ejecutar la matriz cruzada. iPadOS: instalación y matriz física completas pendientes.
- Ejecutar pruebas cruzadas de creación, edición, adjuntos, movimientos, borrados, conflictos, recuperación e interrupciones con dispositivos reales y bóvedas ficticias independientes. Probar dos personas y sus dispositivos en el mismo servidor.
- Ejecutar CI y pruebas automatizadas pertinentes de la versión final, registrar cobertura y resultados; volver a contrastar individualmente todos los RF y AC, documentar limitaciones y contar con auditoría independiente antes de declarar producción.

## Evidencia y límites actuales

En una base PostgreSQL desechable, `TestTwoVaultCredentialIsolationPostgres` comprobó dos bóvedas sintéticas: cada credencial accede a su cursor, las credenciales cruzadas reciben 401 en rutas de sincronización, historial, recuperación, operaciones, capacidades y emisión de tickets, y revocar un dispositivo no bloquea el cursor de la otra bóveda. La suite de integración PostgreSQL pasó el 9 de diciembre de 2026. Esta prueba no cubre el alta de personas, varias credenciales por bóveda, cifrado independiente, aislamiento de notificaciones en conexiones activas ni dispositivos físicos; RF-13 sigue pendiente.

La ampliación de esa prueba verificó que un canje o cancelación con bóveda equivocada recibe 401 sin impedir el canje correcto, que el canje correcto se puede repetir y que una cancelación correcta es reintentable y bloquea el canje. Se probó con PostgreSQL aislado el 9 de diciembre de 2026; aún no se instaló ni verificó en el servidor o los dispositivos reales. Los intentos rechazados se conservan para revisión y todavía falta una forma integral de resolverlos sin intervención administrativa.

El 9 de diciembre de 2026 se ejecutaron en PostgreSQL aislado dos altas administrativas y una invitación por bóveda; las credenciales cruzadas fueron rechazadas. Las pruebas de scripts con funciones simuladas cubrieron la selección de bóveda, permisos y conservación de un archivo tras un resultado incierto. Esto no equivale a probar los nuevos comandos LAN completos en Ubuntu ni a validar dos personas, sus claves o sus dispositivos físicos.

En PostgreSQL aislado se probó la baja de una bóveda sintética con dos dispositivos, la conservación de la otra, el rechazo de invitaciones antiguas y la creación de una credencial nueva. Con un código y datos ficticios se derivó la clave del sobre conservado y se descifró una revisión; también se rechazaron una segunda recuperación concurrente y la baja en modo experimental de carpetas. Falta probar el procedimiento completo en Obsidian y Ubuntu, incluida la administración de credenciales recuperadas, interrupciones físicas y restauraciones divergentes.

El 9 de diciembre de 2026 la integración aislada también verificó reanudar una recuperación con el mismo archivo antes o después de confirmar la transacción, confirmar simultáneamente la misma credencial y rechazar su reactivación tras revocarla. La baja incorpora un recibo transaccional para reintentar con el mismo UUID sin revocar credenciales posteriores; falta validar actualización, el flujo LAN completo y el comportamiento tras restauraciones divergentes e interrupciones físicas. No se ha instalado este cambio en el servidor real.

En PostgreSQL aislado se verificó que repetir una baja ya confirmada conserva una credencial recuperada después, que el mismo UUID no se acepta para otra bóveda y que una protección de recibos deshabilitada impide la baja. Un respaldo y una restauración sintéticos conservaron el recibo y permitieron repetir la operación sin revocar el dispositivo recuperado. Este ensayo no demuestra seguridad frente a una restauración anterior al recibo, ni sustituye las pruebas en Ubuntu.

Las pruebas de scripts con Docker simulado verificaron la selección de una credencial recuperada, la conservación de los archivos originales tras una interrupción, el reintento con `--resume` y el rechazo de destinos y archivos inseguros. El recorrido LAN completo todavía no se ha ejecutado en Ubuntu ni en una instalación real.

La preparación automática de una copia para una actualización incremental de adjunto se verificó con dos clientes sintéticos y también contra la API y PostgreSQL aislados: conservó los bytes locales y la revisión pendiente, y dejó visible una copia remota autenticada. La prueba sintética cubre reintento, edición local y fallo de escritura. No verifica el adaptador ni los avisos en Obsidian real, y no habilita reemplazo binario automático.

Una prueba con clientes TypeScript sintéticos, API HTTP/WebSocket local y PostgreSQL aislado ejercita dos bóvedas, cada una con dos dispositivos y una clave de recuperación independiente: vinculación reintentada, escritura, descarga, historial, recuperación de clave y conexión de notificaciones. También verifica el rechazo cruzado de credenciales y claves, y que una revocación no afecte a la otra bóveda. No verifica el aislamiento de señales entre conexiones activas, no representa personas ni plataformas físicas y no cubre todos los tipos de archivo, conflictos o ciclos de vida.

Mac, Windows e iPhone intercambiaron notas ficticias; se comprobó un archivo `.base` y un movimiento requirió revisión. El usuario informó un conflicto en Mac y la conservación de una copia; después aclaró que una prueba posterior comparaba notas diferentes. Las 591 pruebas del complemento y la integración con API y PostgreSQL aislados pasaron para la corrección de conflictos, sin probar aún su instalación física. El Ubuntu del usuario tiene Jasync accesible por HTTPS privado, pero no se ha verificado directamente el estado del servidor después de la última publicación. Estas observaciones no acreditan las funciones pendientes ni producción.
