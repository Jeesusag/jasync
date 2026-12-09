# ADR-007: distribución y actualización del complemento

Estado: **evaluación pendiente**. La bóveda ZIP usada en los ensayos es una copia ficticia para instalar una versión concreta, no el proceso de instalación o actualización de producción.

## Restricciones y opciones

- El [directorio comunitario de Obsidian](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin) permite instalar el complemento desde Obsidian tras su revisión y distribuir actualizaciones mediante versiones de GitHub. Exige, entre otros elementos, `README.md`, `LICENSE` y `manifest.json` en la raíz del repositorio de distribución, una etiqueta que coincida con la versión y archivos compilados adjuntos a cada versión. El proyecto actual tiene el manifiesto en `plugin/` y no se encontró un archivo `LICENSE` del proyecto; el titular debe decidir la licencia. No se ha evaluado el cumplimiento completo ni solicitado la publicación.
- Las [políticas de Obsidian](https://docs.obsidian.md/community-directory/developer-policies) prohíben a los complementos publicados instalarse o actualizarse por sí mismos o actualizar dependencias. Una solución de actualización de Jasync no debe depender de esa conducta si se pretende usar el directorio oficial.
- El directorio admite, según su [documentación](https://docs.obsidian.md/community-directory/manage-entry#Add%20a%20private%20source%20repository), mantener el código fuente en un repositorio privado con acceso de lectura para su aplicación de GitHub, pero exige un repositorio público para los artefactos y una ficha pública. Eso no equivale a una distribución enteramente privada.
- [BRAT](https://github.com/TfTHacker/obsidian42-brat) declara que facilita instalar y actualizar complementos de prueba desde GitHub. Requiere incorporar y confiar en otro complemento y en la fuente de los artefactos. No se ha establecido su idoneidad para un repositorio privado, la política de actualización, su seguridad o su funcionamiento en los dispositivos de Jasync; no se ha instalado para esta prueba.

## Requisitos antes de adoptar un canal

La instalación no debe copiar ni mezclar la bóveda de otro dispositivo, los diarios, las credenciales o la clave de recuperación. Cada dispositivo debe vincularse por separado. Antes de actualizar, el procedimiento debe respaldar el estado, detener la sincronización, comprobar compatibilidad de versión y describir recuperación ante una instalación interrumpida. Una suma de comprobación entregada junto al paquete detecta errores accidentales, pero por sí sola no autentica su origen. La reversión solo puede ofrecerse cuando se haya probado que la versión antigua puede leer los diarios y el protocolo; de lo contrario debe mantenerse detenida y seguir un procedimiento de recuperación.

Faltan pruebas físicas de instalación y actualización en las cinco plataformas, verificación independiente de seguridad, una decisión sobre visibilidad y licencia, y una revisión de las políticas aplicables. No publicar versiones ni habilitar actualizaciones automáticas mientras el producto siga experimental y sin verificar estos requisitos.
