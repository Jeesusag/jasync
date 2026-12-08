# ADR 006: recuperación de vinculación tras pérdida de respuesta

Estado: **implementación experimental integrada, sin validación de producción**. El complemento guarda y comprueba un registro pendiente antes de enviar el canje nuevo, reintenta los mismos datos y solicita revisar la bóveda antes de finalizar. Una prueba sintética con cliente, API y PostgreSQL recuperó una respuesta perdida después del commit. Se conservó la recuperación local de registros pendientes del protocolo anterior. Persisten las limitaciones y verificaciones de abajo.

## Problema

En el protocolo anterior el servidor genera el token durante el canje y guarda únicamente su hash. Si confirma la transacción y se pierde la respuesta, el cliente no conoce ese token y el servidor no puede reenviarlo. Los registros anteriores que ya recibieron una respuesta todavía pueden finalizarse localmente, pero una respuesta perdida del protocolo anterior puede exigir otra invitación.

## Invariantes para un protocolo futuro

- El cliente debe conservar de forma segura todo el material necesario **antes** de enviar el primer canje. Repetir una solicitud tras un fallo no debe generar otra identidad o credencial.
- El servidor debe vincular transaccionalmente la invitación consumida, la identidad de dispositivo y el hash de la credencial. Un reintento solo puede confirmar exactamente esa vinculación; otra identidad o credencial debe rechazarse sin crear dispositivos.
- La emisión, el canje, la revocación y el reintento deben serializarse con el bloqueo de la bóveda. Debe definirse explícitamente la política de expiración y de revocación del emisor y del dispositivo ya creado, sin reactivar invitaciones ni dispositivos revocados.
- La respuesta nunca debe revelar una credencial que el solicitante no haya demostrado poseer. No se almacenarán tokens en claro en PostgreSQL ni se registrarán invitaciones o credenciales.
- El formato nuevo necesita ruta o versión inequívoca, contrato API, migración, privilegios y comprobaciones de esquema. Un 404 de una instancia detrás de un proxy no demuestra que todas las instancias sean antiguas; no hacer fallback automático después de una solicitud de resultado incierto.
- El registro pendiente debe resistir fallos de escritura, cierre, reintentos y coexistencia de bóvedas. La interfaz debe mostrar el destino antes de completar el vínculo y no sobrescribir un vínculo o una credencial distintos. El almacén de secretos de Obsidian no garantiza por sí solo durabilidad física ni exclusión entre procesos.

## Alternativa a evaluar

Un canje versionado podría usar una identidad y una credencial aleatorias generadas por el cliente y guardadas junto con la invitación en el almacén de secretos antes de la solicitud. El servidor guardaría el hash de la credencial y una referencia inmutable al dispositivo creado; un reintento idéntico comprobaría ambas. Esta descripción no es una aprobación del diseño: faltan la revisión de amenazas, las decisiones de expiración y limpieza, la negociación entre versiones y pruebas de seguridad independientes.

La operación interna experimental rechaza un primer canje caducado o de un emisor revocado. Una repetición exacta después de un canje confirmado se permite aun después de caducar la invitación o revocar al emisor, mientras el dispositivo creado siga activo; revocar ese dispositivo impide repetirlo. Estas reglas necesitan revisión antes de exponer el protocolo. Las invitaciones consumidas por la versión anterior no adquieren una asociación recuperable.

Antes de aplicar la migración 009 deben detenerse las instancias antiguas y verificarse los respaldos; después debe actualizarse el rol de API con `grant-api`. Una prueba sintética verificó la restauración del esquema y la operación con el rol restringido; falta comprobar que una asociación creada antes del respaldo pueda reintentarse después de restaurarla, así como el despliegue entre versiones.

El complemento actualizado requiere la ruta nueva; no cambia automáticamente al protocolo anterior ante un 404 u otro resultado incierto. Conserva el registro pendiente ante errores, incluso si el servidor no admite la ruta o la invitación ya no puede canjearse. Todavía falta diseñar y verificar una cancelación explícita que permita gestionar esos casos sin descartar inadvertidamente una vinculación confirmada. Los complementos anteriores no comprenden el registro pendiente de versión 2: no volver a una versión anterior mientras exista ese registro.

## Verificación necesaria

Ampliar las pruebas de ambos órdenes de las carreras entre canjes, revocación y expiración; respuesta perdida antes del commit; reinicio del cliente en cada escritura local; solicitudes con código, identidad o credencial distintos; y recuperación tras respaldo y restauración. Verificar múltiples instancias de API, clientes antiguos, durabilidad y dispositivos físicos antes de considerar el protocolo apto para uso real.
