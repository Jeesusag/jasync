# ADR 005: barrera de compatibilidad para formatos cifrados

Estado: implementación parcial y pendiente de auditoría. No autoriza activar carpetas ni otros formatos nuevos.

Avance parcial: la migración 007 y una API autenticada registran y consultan declaraciones de soporte de carpeta por dispositivo activo, con estado desconocido por defecto. Se serializan con la vinculación y revocación bajo el bloqueo de bóveda. El complemento actual declara que no admite carpetas completas y verifica su propio estado cuando el servidor anuncia estas capacidades; también dispone de un lector estricto del inventario, aún no conectado a una transición. El inventario es informativo: no comprueba ejecutables, no establece una barrera de downgrade y no activa el formato.

Un comando experimental muestra las declaraciones y distingue al dispositivo actual. La presentación aclara que son datos sujetos a cambios y no activa el formato; se probó con un adaptador simulado, no en Obsidian real.

Un ensayo con dos restauraciones sintéticas conservó declaraciones `false`, desconocida y `true` de un dispositivo revocado, y verificó el inventario con un rol restringido. La recuperación operativa y los cambios de servicio en la infraestructura elegida no se han validado.

La barrera experimental de la base impide la entrada de dispositivos no declarados tras la activación. Las rutas actuales de revisiones, snapshot, historial y cancelación rechazan el modo activado dentro de la misma transacción que bloquea la bóveda; las señales de eventos antiguas dejan de autorizarse. Las capacidades devuelven `revision_protocol: 0` en ese modo. Una prueba controlada comprobó que una lectura y una escritura antiguas que esperan a la activación son rechazadas. Todavía no existen las rutas nuevas de revisiones ni una transición operativa completa: activar ahora la barrera detendría la sincronización. Una instancia antigua en ejecución que ignore estas comprobaciones sigue siendo un riesgo y debe detenerse durante la actualización.

El servidor ya prepara operaciones internas separadas para revisiones, snapshot, historial, cancelación y eventos compatibles con carpetas. Las operaciones de revisiones comprueban el modo activo y la declaración positiva del dispositivo bajo el bloqueo de la bóveda, y siguen admitiendo lecturas de historial anterior; la comprobación de eventos consulta el estado actual. No están expuestas por la API ni integradas en el complemento; antes de usarlas faltan el contrato de las rutas nuevas, el formato exterior autenticado, la transición y las pruebas de compatibilidad y seguridad.

## Problema

El endpoint actual anuncia las capacidades del proceso de API, no las de los dispositivos de la bóveda. Las revisiones usan el mismo protocolo exterior 1 y el servidor no puede saber si un ciphertext contiene una carpeta. Un cliente antiguo puede recibirlo sin entenderlo; la consulta previa al servidor tampoco excluye versiones antiguas detrás de un proxy. Los dispositivos desconectados y las invitaciones sin canjear siguen siendo relevantes.

## Invariantes propuestos

- Toda bóveda comienza en el formato anterior. El cambio al formato ampliado es explícito, durable y monotónico: una vez publicado contenido que lo requiera, volver al formato anterior exige un procedimiento de migración y recuperación todavía no diseñado.
- El cambio solo procede si cada dispositivo no revocado ha confirmado soporte suficiente. Un dispositivo desconectado que no lo haya confirmado bloquea el cambio; el operador puede actualizarlo o revocarlo explícitamente. No se infiere soporte por antigüedad, actividad ni versión del servidor.
- El cambio, el alta y la revocación de dispositivos y el canje de invitaciones se serializan con el mismo bloqueo de bóveda que las escrituras. La comprobación y la adopción del formato son una sola transacción. Un alta concurrente no puede eludir la condición.
- Después del cambio, el servidor debe rechazar las rutas de lectura y escritura antiguas y el canje antiguo; no basta con que el cliente nuevo pregunte al servidor. Las rutas nuevas exigen una declaración de protocolo y la autorización del dispositivo en cada solicitud, incluidas revisiones, snapshots, historial, WebSocket y reconexión. Las credenciales existentes no identifican por sí solas el binario que las usa.
- Las invitaciones anteriores al cambio no deben permitir incorporar silenciosamente un cliente incompatible. El canje debe validar el formato vigente bajo el bloqueo antes de consumir la invitación; un fallo no debe consumirla. Las invitaciones ya emitidas, las respuestas perdidas y la revocación del emisor deben conservar sus garantías actuales.
- El formato de cada revisión debe ser inequívoco y estar ligado criptográficamente al contexto autenticado, además de validarse en el contrato de API y en el almacenamiento. Una etiqueta exterior no autenticada puede alterarse; el cliente debe rechazar cualquier discrepancia. La compatibilidad histórica y la lectura de revisiones anteriores requieren una especificación y migración expresas.
- La negociación es una garantía de compatibilidad entre participantes honestos, no una atestación del ejecutable ni una defensa frente a un servidor o dispositivo malicioso. Una declaración falsa de soporte no demuestra que el cliente pueda procesar el contenido.
- La transición exige actualizar todas las instancias de API y los procesos de administración. No se permite mezclar procesos que ignoren la barrera; la migración y los privilegios deben impedir que un escritor antiguo la evada, o bien el despliegue debe mantenerlos detenidos de forma verificable. Un anuncio servido por una sola instancia no demuestra que todas sean compatibles.

## Trabajo requerido antes de habilitarlo

Definir la versión de API y el contexto autenticado sin romper la lectura histórica; diseñar migraciones, permisos y protección frente a escritores antiguos; implementar registro y retirada de capacidades, transición transaccional, restricciones de lectura y vinculación; actualizar cliente, contratos, documentación y recuperación. Probar carreras entre transición, vinculación, revocación y escritura, reintentos y respuestas perdidas, múltiples procesos, restauración, servidor antiguo, dispositivo desconectado y downgrade. Auditar la solución y ensayarla en dispositivos reales antes de activar carpetas.
