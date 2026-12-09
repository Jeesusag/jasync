# Auditoría de requisitos

Revisión iniciada el 5 de diciembre y actualizada parcialmente el 8 de diciembre de 2026; el cierre y los siguientes pasos están en [retomar el proyecto](retomar-2026-12-08.md). Basada en `Jasync_Requerimientos.md`, el código y `estado.md`. «Parcial» no implica que el criterio de aceptación esté aprobado. La evidencia sintética no reemplaza dispositivos físicos ni una revisión independiente.

Actualización de la prueba LAN del 9 de diciembre: el usuario puso en marcha el servicio en Ubuntu y confirmó HTTPS desde Mac y Windows. Con bóvedas ficticias vinculadas observó notas en ambos sentidos mediante ciclos manuales y otra nota después de reiniciar Obsidian en Windows y desbloquear su clave. Más tarde confirmó ediciones automáticas en ambos sentidos con Obsidian visible y ningún ciclo manual. El envío de un archivo `.base` funcionó tras activar adjuntos; un movimiento previo requirió revisión manual. La prueba sintética de Windows informó un error genérico y mantiene su estado pendiente. Una negociación WSS sin autenticación recibió 101; aún no prueba una sesión autenticada. Véase [pruebas externas](pruebas-externas-pendientes.md) para los límites y pendientes.

Una prueba real en Mac detectó que la nota creada por el intercambio sintético podía detener la primera sincronización por colisión. El código nuevo reconoce únicamente una prueba propia con evidencia autenticada y contenido local intacto; falta verificarlo en Obsidian real y no se modifica la política de colisiones para otras notas.

El servidor admite una lista explícita de orígenes para HTTP y WebSocket, verificada mediante pruebas locales. La API usada en el intento Android aún tenía solo el origen de escritorio; faltan verificar los orígenes reales, TLS y la conexión física y actualizar el servidor de prueba de forma controlada.

Actualización parcial del 9 de diciembre: la resolución manual de notas, adjuntos y rutas verifica la revisión preparada antes de retirar trabajo o reemplazar contenido. No es una transacción conjunta con el servidor y no verifica el historial ya confirmado. La revisión experimental de carpetas sigue pendiente de integración y validación.

La revisión experimental de carpetas también comprueba la revisión preparada antes de aplicar metadatos; una prueba cubre un cambio de respuesta entre verificaciones. Esto no completa su integración ni elimina las carreras posteriores.

Otra comprobación tras aplicar los metadatos impide confirmar el cursor si se detecta un cambio durante la aplicación; los metadatos ya aplicados no se revierten y el reintento necesita recuperar la revisión original.

Los diarios nuevos guardan una huella de la última revisión incremental confirmada o del corte de una instantánea nueva y los ciclos la contrastan antes de descargar o enviar. No cubre todos los checkpoints de instantáneas anteriores ni diarios anteriores hasta su siguiente confirmación, y también se contrasta en la revisión manual; una coincidencia no demuestra que toda la historia anterior sea igual. Faltan migración verificable, encadenamiento o evidencia equivalente y recuperación de divergencias.

Cuando el diario de descarga sigue en el corte de una instantánea terminada, la inicialización compara las huellas de ambos diarios y rechaza una ausencia o discrepancia. Si el cursor ya avanzó, esa comparación no demuestra la historia intermedia.

Los ciclos también vuelven a consultar el corte guardado antes de intercambiar revisiones, incluso después de avanzar el cursor. El ciclo experimental versión 2 bloquea operaciones antiguas en cola en lugar de enviarlas sin precondición; falta implementar su reconciliación. La revisión manual que modifica datos o diarios también comprueba el corte y rechaza instantáneas incompletas; la comprobación no demuestra la historia intermedia.

Si una operación antigua ya fue confirmada, el ciclo experimental puede identificarla por lectura del historial y confirmar la cola tras comparar sus bytes; no reenvía la operación. Las no encontradas siguen pendientes y requieren una conversión y recuperación seguras.

Existe un coordinador experimental de conversión con intención y reemplazo durable; requiere archivado verificado proporcionado por el llamador y validación completa del contenido. Un adaptador experimental de archivos usa el archivador cifrado real y conserva la base; todavía no está conectado al complemento ni al flujo de transición, y las carpetas antiguas siguen bloqueadas. No se considera completada la migración.

Pruebas sintéticas recuperaron la base de borrados y movimientos migrados y conservaron la operación cuando un evento de ruta llegó durante la cancelación. La barrera depende de serialización externa y no es una transacción con el sistema de archivos.

La migración también rechaza un servidor cuyo cursor precede el diario local o la base en cola y vuelve a comprobarlo antes de sustituirla. Un cursor suficiente no demuestra continuidad completa del historial; faltan reconciliación de divergencias y ensayos físicos.

Los dos ciclos y la migración explícita de archivos comparten una exclusión por bóveda y dispositivo dentro del proceso JavaScript. No cubre procesos separados, ventanas independientes ni todas las acciones manuales; no equivale a un bloqueo del sistema de archivos.

Las opciones de sincronización preparadas por el complemento también se vinculan a la sesión de clave concreta: un bloqueo seguido de desbloqueo no vuelve a activar la comprobación de una operación antigua. Quedan por revisar otras operaciones, llamadas ya iniciadas y cierres físicos.

La resolución de conflictos de notas y adjuntos y la preparación de revisiones de ruta también usan esa exclusión en el mismo proceso. Permanecen acciones y procesos fuera de su alcance.

Ante un fallo después de actualizar el índice de una operación ya confirmada, la recuperación reutiliza la base cifrada previamente archivada; si falta, conserva la cola y se detiene. La evidencia es sintética y el flujo sigue sin estar integrado en la interfaz.

| Requisito | Estado y trabajo pendiente |
| --- | --- |
| RF-13 | Pendiente: el esquema separa bóvedas y dispositivos, y existen comprobaciones parciales de acceso cruzado. Faltan identidad y administración por persona, alta y recuperación independientes, baja segura, aislamiento integral y pruebas con varias personas en el mismo servidor. |
| RF-01, RF-12 | Parcial: inicialización, invitaciones y credenciales por dispositivo existen. El flujo experimental conserva los datos antes del canje o de su cancelación, y pruebas sintéticas recuperaron respuestas perdidas; los registros pendientes anteriores siguen siendo recuperables si se recibió la respuesta. Faltan la revisión independiente de seguridad, la durabilidad real, la compatibilidad entre versiones y la experiencia entre dispositivos físicos; un servidor inaccesible o antiguo puede impedir confirmar una cancelación. QR es opcional. Véase [ADR 006](adr/006-vinculacion-reintentable.md). |
| RF-02 | Parcial: ciclo automático de Markdown optativo, reanudación y polling; probar apertura, primer plano, bloqueo y reconexión en cada plataforma. |
| RF-03 | Parcial: señales WebSocket con tickets efímeros y respaldo REST probadas localmente; faltan WSS real, dispositivos y medición de latencia. |
| RF-04 | Parcial: Markdown, adjuntos nuevos y operaciones explícitas de archivo y de descendientes de carpeta con revisión manual. La barrera experimental y un ciclo versión 2 se probaron con datos sintéticos, incluidos reintentos, instantáneas y revisión de carpetas. El ciclo no está conectado a la interfaz ni activa la barrera; faltan aplicación real de carpetas, automatización completa y validación en dispositivos. |
| RF-05 | Parcial: diario, idempotencia y pruebas sintéticas; faltan fallos físicos, adaptadores reales y cobertura de todas las operaciones. |
| RF-06 | Parcial: conflictos Markdown, binarios y cambios de ruta con operaciones en cola y recuperación sintética; las operaciones conflictivas retiradas y las bases necesarias para recuperar borrados se conservan cifradas y pueden exportarse por identificador. Los cambios remotos de ruta y reemplazos binarios requieren revisión manual. Falta validar los flujos en Obsidian, gestionar retención y cubrir todos los estados. |
| RF-07 | Parcial: sobres cifrados, autenticación, recuperación y revocación; faltan rotación, protección integral de red y revisión independiente. |
| RF-08 | Parcial: historial y restauración Markdown, incluso desde revisiones de ruta; los adjuntos admiten copias autenticadas y restauración con un adaptador binario atómico, y los archivos borrados requieren revisión manual. Faltan pruebas reales de interfaz y resolución automática segura. |
| RF-09 | Parcial: configuración, ejecución manual y estado experimental; faltan estados completos y diagnóstico de todas las clases de archivo. |
| RF-10 | Parcial: Compose y scripts experimentales; el usuario puso en marcha API y Nginx en Ubuntu y comprobó HTTPS desde la Mac. Faltan auditoría de privilegios, reinicio y actualización operativos, restauración y controles de red completos. |
| RF-11 | Parcial: Git y CI preparan un artefacto experimental con SHA-256 y avisos de terceros; faltan licencia propia, publicación privada autorizada y entrega validada. |

| Aceptación | Evidencia actual y pendientes |
| --- | --- |
| AC-01 | Parcial: clientes sintéticos y prueba Windows; faltan primera descarga y convergencia real con dispositivos distintos. |
| AC-02 | Parcial: manejadores de primer plano; falta matriz física y desbloqueo/reanudación. |
| AC-03 | Parcial: notificación WebSocket y recuperación REST sintéticas; faltan WSS y medición de latencia bajo condiciones reales registradas. |
| AC-04 | Parcial: prueba Windows y pruebas sintéticas; falta cierre forzado y matriz real. |
| AC-05 | Parcial: ACK perdido probado en cola y clientes sintéticos; ampliar a clases de archivo y dispositivos. |
| AC-06 | Parcial: conflictos de texto y adjuntos sintéticos; faltan integración real y demás operaciones. |
| AC-07 | Parcial: orden transaccional y snapshot paginado con corte estable probados en PostgreSQL; el cliente inicializa desde el snapshot y recupera cambios posteriores. Se probaron interrupciones de escritura, reconexión y colisiones sintéticas; faltan cierre forzado real y más casos de corrupción. |
| AC-08 | Parcial: movimientos, borrados y restauración explícitos con revisión manual entre clientes sintéticos; se conservaron ediciones en cola y se ensayaron movimientos y borrados de descendientes de carpeta. Faltan carpetas vacías, automatización, otras combinaciones y validación real. |
| AC-09 | Parcial: pruebas sintéticas de aplicación y conflicto; falta concurrencia completa en Obsidian. |
| AC-10 | Parcial: bytes de adjuntos entre motores sintéticos y adaptador experimental de creación/revisión; sin prueba física ni mediciones móviles. |
| AC-11 | Parcial: fallo de escritura y diario incompleto probados; faltan disco, permisos, corrupción y cierre forzado reales. |
| AC-12 | Parcial: pruebas de AES-GCM y contexto; el sobre experimental versión 2 autentica versión, formato y emisor, y se probó con transporte, almacenamiento y los cuatro tipos de contenido sintéticos. Faltan integración en la interfaz, cobertura integral y auditoría independiente. |
| AC-13 | Parcial: inspección sintética anterior; falta verificar tráfico, logs y respaldo integralmente. |
| AC-14 | Parcial: autenticación, revocación y expiración probadas; faltan controles completos y notificaciones. |
| AC-15 | Parcial: restauración Markdown, recuperación de archivos borrados y de clave sintéticas; falta reinstalación real y verificación en dispositivos. |
| AC-16 | Pendiente: rotación y distribución de claves. |
| AC-17 | Parcial: Compose y persistencia sintéticos en macOS; el usuario informó que API y base funcionan en Ubuntu. Faltan verificar reinicio, persistencia y actualización operativos en ese servidor. |
| AC-18 | Parcial: respaldo y restauración sintéticos hasta el esquema 015, incluidas etiquetas, reintentos y recuperación del sobre y descifrado por el cliente de una operación versión 2, también con rol limitado. Faltan distribución y rotación de claves, cambio de servicio y operación real. |
| AC-19 | Parcial: validación de rutas y colisiones, incluidos archivos que bloquean rutas descendientes en el inventario inicial; faltan serialización entre dispositivos, enlaces simbólicos y pruebas reales entre plataformas. |
| AC-20 | Parcial: workflow prepara artefacto experimental con checksums; faltan ejecución remota del workflow y auditoría de secretos/dependencias. |
| AC-21 | Parcial: el usuario activó y vinculó el complemento en iPhone, completó un ciclo manual y confirmó que ve los archivos de prueba. El usuario también informó recepción automática en ambos sentidos con la Mac. Faltan ciclo de vida y reconexión en iPhone, pruebas físicas en iPadOS e instalación y actualización reproducibles. |
| AC-22 | Parcial: el usuario activó el complemento en Mac y Windows y confirmó edición cruzada automática, reinicio y reconexión en escenarios de prueba; un movimiento requirió revisión. Faltan actualización entre versiones y cobertura integral de conflictos e interrupciones en ambos. |
| AC-23 | Parcial: el servidor tenía Nginx y otro proyecto Compose antes del despliegue; Jasync responde en una ruta privada separada. Falta verificar de forma integral que los demás servicios siguen funcionando y ensayar recuperación. |
| AC-24 | Parcial: estados y errores; faltan distinciones completas y demostrar que no hay confirmaciones engañosas. |
| AC-25 | Pendiente: la autorización tiene alcance de bóveda y hay pruebas parciales, pero falta la matriz integral con varias personas, claves y dispositivos independientes. |
| AC-26 | Pendiente: no existe un flujo completo y validado para alta, recuperación y baja de personas sin afectar otras bóvedas. |

También quedan límites de tasa y red completos, resistencia a pérdida o corrupción del estado, negociación y compatibilidad de formatos entre versiones, revisión de dependencias, claves históricas, recuperación ante pérdida del servidor y procedimientos comprobados de reversión. La API dispone de inventario de declaraciones y una barrera experimental; las declaraciones no atestan ejecutables y la transición completa aún no está integrada ni autorizada. Ya hay límites experimentales de concurrencia y cuota de ciphertext, que no equivalen a un límite de disco. Las verificaciones dependientes de hardware, infraestructura o auditoría se detallan en [pruebas externas pendientes](pruebas-externas-pendientes.md).

El almacenamiento actual exige la precondición de cursor para todas las escrituras nuevas versión 2; las confirmadas pueden reintentarse sin ella. El ciclo experimental la usa para creaciones y cambios de ruta. Falta coordinar la actualización de servidores y demostrar que todos los clientes revisan el inventario. No se considera resuelta la colisión entre dispositivos.

La capacidad de precondición se anuncia por instancia y el transporte experimental puede verificarla antes de enviar un corte. Pasaron pruebas sintéticas de soporte ausente, conflicto y recuperación de respuesta perdida, y una creación mediante el ciclo con HTTP y PostgreSQL aislado; siguen pendientes la integración completa y la coordinación de todas las instancias.

La carrera entre el inventario y el envío condicionado también se verificó con dos dispositivos y credenciales sintéticas por HTTP y PostgreSQL aislado: el corte obsoleto se rechazó y se conservó la operación. El ensayo utiliza claves sintéticas independientes y no verifica dispositivos físicos ni exige la condición a todos los clientes.

La migración 014 añade una comprobación de cursor bajo bloqueo de bóveda en la base, aplicable a inserciones nuevas de los formatos afectados incluso si el escritor omite la columna. Se verificaron una actualización sintética desde 013, conservación histórica y rechazo del escritor anterior. Faltan respaldo y restauración operativos con 014, verificación de clientes y auditoría de permisos y despliegue.

Un respaldo y restauración sintéticos del esquema 014 a una base separada conservaron la revisión versión 2 y permitieron reintentarla. No se ensayaron recuperación criptográfica completa ni cambio del servicio real.

La preparación de notas y adjuntos comprueba la base local antes del envío; las pruebas conservan la cola si desaparece o cambia y cubren recuperación tras confirmar el índice. No demuestra exclusión entre procesos ni durabilidad física.

La revisión experimental de rutas evita decodificar una copia binaria completa del adjunto pendiente, pero aún procesa el contenido cifrado completo. Faltan mediciones de memoria y tiempo en móviles.

El ciclo versión 1 comprueba el inventario para creaciones pendientes también en bóvedas ya establecidas. Una prueba sintética cubrió creación simultánea durante desconexión y ausencia de inventario; permanece la carrera entre consulta y envío, que requiere protección transaccional y compatibilidad de clientes.

El cliente versión 1 condiciona ahora cada creación al corte de inventario y exige el anuncio del servidor. Una integración HTTP/PostgreSQL con dos dispositivos sintéticos intercaló una creación y conservó la cola. La condición aún es opcional para otros clientes y requiere una transición compatible y pruebas reales.

El ciclo versión 1 comprueba ahora destinos de movimientos y restauraciones y condiciona también borrados explícitos. Una prueba sintética intercaló una creación en un destino de movimiento; faltan obligatoriedad para todos los escritores, auditoría y mediciones reales de rendimiento.

Los ciclos versión 1 y 2 condicionan también las ediciones de contenido y recuperan reintentos con acuse perdido en pruebas sintéticas. El servidor aún acepta ciertas escrituras sin condición y consultar el corte puede transferir una revisión completa; faltan obligatoriedad compatible y mediciones.

Una consulta autenticada compacta evita transferir revisiones para leer el cursor en ediciones y borrados cuando el servidor la implementa; existe compatibilidad por snapshot solo ante 404. Los inventarios de destinos siguen completos y faltan mediciones en dispositivos reales.

El transporte versión 1 valida que el cursor confirmado supere la base también cuando utiliza huellas compactas; la cola conserva su propia comprobación. Se probó que respuestas iguales o anteriores dejan la operación pendiente.

La migración 015 amplía la barrera de cursor a toda nueva revisión versión 2; conserva ediciones históricas y reintentos confirmados. Se probó la actualización desde 014 y el rechazo de un escritor sin condición, además de respaldo/restauración sintéticos. La condición sigue siendo opcional para versión 1 y falta la transición operativa.

Los ciclos detienen envíos condicionados si el cursor del servidor retrocede por debajo del diario de descargas, incluida una revisión preparada. El cursor por sí solo no detecta una historia divergente con valor igual o mayor; siguen pendientes identidad de historia y recuperación operativa.

Si hay una revisión preparada, los ciclos la contrastan con la revisión individual del servidor antes de enviar y el descargador antes de aplicarla cuando el transporte ofrece esa lectura. Una prueba conserva ambos diarios ante ciphertext diferente. No se verifica así el historial ya confirmado y hay una lectura adicional por revisión; faltan identidad durable, mediciones y recuperación operativa.

La comparación puede utilizar la huella compacta del servidor y conserva una lectura completa como alternativa cuando no existe el endpoint. Esto reduce transferencia, pero no elimina la solicitud ni verifica el historial confirmado; faltan mediciones y recuperación operativa.

El snapshot contrasta la revisión preparada y comprueba el cursor antes de completar su diario cuando el transporte ofrece esas lecturas. Se probaron una revisión diferente, retroceso del servidor y recuperación del checkpoint final; faltan identidad durable de páginas ya aplicadas y ensayo físico.

El parser de snapshots rechaza estados imposibles que podrían hacer avanzar el cursor sin páginas procesadas, para ambos protocolos. Quedan pendientes corrupción estructuralmente plausible, identidad durable y pruebas físicas.
