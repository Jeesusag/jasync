# Estado de verificación

Jasync sigue siendo experimental. No usar bóvedas reales ni exponer el servidor públicamente.

- La API y PostgreSQL implementan autenticación por dispositivo, invitaciones de un uso, revocación, historial, operaciones idempotentes y migraciones verificadas. Hay pruebas con HTTP y PostgreSQL efímeros.
- El complemento incorpora vinculación experimental, almacenamiento del token y recuperación de una clave cifrada con Argon2id y AES-GCM. Se probó en Obsidian de Windows con un servidor temporal y datos sintéticos; no está auditado ni probado en iOS o macOS.
- Una prueba en Obsidian cifró, envió y recibió notas sintéticas en una bóveda de prueba, incluso tras un cierre normal y reapertura. No demuestra sincronización general ni dos dispositivos reales.
- En Obsidian 1.15.1 de Windows, una versión de prueba del ciclo automático subió cuatro notas de la bóveda `test` y detectó la creación y edición de una quinta contra un servidor temporal. Las seis revisiones y los archivos de estado inspeccionados no contenían el texto o la ruta sintéticos en claro. Se desactivó el ciclo y se retiró el servidor. No se probó la recepción del ciclo general con dos instancias reales.
- Un cliente Node contra la API y PostgreSQL efímeros comprueba intercambio de varios archivos, detección de ediciones simultáneas, copia de la versión local y aplicación de la remota. También comprueba la restauración de una revisión y la conservación de la versión actual; los nuevos comandos de conflicto e historial no se han validado en la interfaz real de Obsidian. Faltan otras formas de conflicto, borrados, movimientos y adjuntos.
- La sincronización automática requiere activación explícita y clave desbloqueada; detecta eventos de bóveda y conectividad y también reconcilia periódicamente. La lógica más reciente de reintentos por red se ha probado por separado, no en la instalación de Obsidian usada arriba.
- El adaptador de almacenamiento de Obsidian detecta algunas escrituras incompletas, pero su API no garantiza fsync ni reemplazo atómico. No se ha demostrado durabilidad ante apagón o pérdida de archivos.
- Compose se probó con credenciales sintéticas, API sin root, PostgreSQL sin puerto publicado y acceso limitado a loopback. Una prueba aislada restauró un respaldo PostgreSQL y descifró una revisión. No es una validación de despliegue o respaldo de producción.
- Antes del uso real faltan la integración completa de sincronización, pruebas de dos dispositivos y recuperación ante fallos físicos, seguridad de red y revisión independiente de seguridad.
- El repositorio remoto está configurado como `origin`; consultar Git para conocer el estado de publicación. Licencia pendiente.
