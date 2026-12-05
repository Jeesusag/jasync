# ADR-002: orden transaccional por bóveda

Estado: experimental. Cada escritura adquiere `FOR UPDATE` en la fila de la bóveda antes de comprobar el dispositivo, la idempotencia y la revisión base. En la misma transacción inserta revisión y recibo, actualiza el puntero del archivo y aumenta el cursor. La revocación adquiere el mismo bloqueo: una escritura que obtuvo el bloqueo primero puede terminar; una que lo obtenga después de la revocación se rechaza. Esta política aún no está conectada a una API ni verificada con PostgreSQL real en este entorno.

La identidad del dispositivo debe ser establecida por la capa de autenticación, no aceptada del cuerpo HTTP. El prototipo no implementa todavía la lectura de cambios, snapshots, invitaciones, migración controlada ni recuperación. No habilitar el almacenamiento para datos reales hasta completar y probar esos componentes.
