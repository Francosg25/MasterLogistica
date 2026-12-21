# Tu primera referencia en MasterLogistica

En **Inicio**, abre tu master. También puedes entrar a **Referencias** y elegir a la persona responsable. Verás las mismas letras y encabezados de tu Excel.

Trabaja en **Vista de operaciones**. Si abres **Hoja de Excel**, estarás consultando el archivo original. Los cambios que guardes en el sistema dejan intacto ese archivo.

## 1. Encuentra lo que necesitas

| Quiero… | Cómo hacerlo |
| --- | --- |
| Buscar una referencia en mi master | Escribe parte de la referencia en el buscador de la hoja y pulsa **Buscar**. Usa la **×** para volver a ver todas. |
| Encontrar un dato en cualquier columna | Pulsa **Ctrl+F**, escribe el dato y usa **Enter** para recorrer los resultados. **Esc** te deja en la celda encontrada. |
| Ir a una columna lejana | Selecciona una celda y pulsa **Ir a columna** o **Alt+G**. Prueba con **Empresa**, **Fecha de entrega** o una letra de tu Excel. Pulsa **Enter** para ir al resultado sin cambiar de fila. |
| Ver solo las filas con la misma BU | Haz clic derecho en la BU y elige **Filtrar por…**. Quita ese filtro con la **×** junto a su nombre. Los demás filtros se conservan. |
| Buscar en todos los masters disponibles | Pulsa **Ctrl+K** y escribe la referencia. Desde su ficha puedes consultar los movimientos. |

Las pestañas inferiores permiten cambiar entre tus masters autorizados. Al regresar a un master en la misma pestaña se recupera la última celda y su desplazamiento cuando la operación sigue disponible. Los filtros, el orden y los anchos se conservan mientras cambias entre masters durante la sesión. En **Mis vistas** asigna un nombre a los filtros, orden y anchos actuales para reutilizarlos en este navegador. **Vista original** limpia los filtros, el orden y los anchos personalizados. Los colores del master se gestionan por separado mediante **Colores**.

En **Inicio**, pulsa **Facturas por aplicar** o **Provisiones vivas** para abrir el mismo periodo y los estados que componen el indicador. Pulsa **Ver todos** para retirar el filtro. En el listado de avisos, usa **Ir a la celda** para localizar la operación exacta; se abren las referencias sin los filtros previos para que el aviso quede visible. El distintivo .ARRASTRE es válido.

**Ctrl+K** también permite abrir secciones y masters por nombre. Escribe, por ejemplo, `factura 12345` para buscar folios, referencias o proveedores del año en curso, o `provisión RM3-0001SI26-M23-MAT` para buscar provisiones del mes actual. Puedes ajustar el periodo después.

**Ctrl+H** busca y reemplaza texto literal en Sender, Consignee, Origen, Destino y Comentarios. Puedes cambiar una coincidencia o confirmar el cambio de varias celdas visibles. Las referencias, identificaciones, fechas e importes quedan fuera del reemplazo masivo.

Para ver más filas, activa **Filas compactas**. El navegador recordará la elección. Si necesitas más espacio, usa **Ampliar master**.

## 2. Captura o corrige

- Para crear una referencia, pulsa **＋ Nueva fila** y escribe o pega tus datos. Cada master muestra 20,000 filas disponibles con SEC y Owner precargados. Son filas de captura, y únicamente se registran en la base de datos cuando capturas datos suficientes de una operación. El SEC se propone automáticamente y puedes borrarlo; el servidor confirma el número al guardar. SEC, Owner, MXG/MXT, BU y TYPE son opcionales al capturar una referencia manual. Para generar una referencia automática se necesitan BU y TYPE. Selecciona cualquier celda y pulsa **Supr** para vaciarla; el cambio se guarda automáticamente.
- Para cambiar un dato, haz doble clic o pulsa **F2**. Si prefieres reemplazarlo completo, selecciona la celda y escribe. En una lista puedes usar la flecha de la celda o **Alt+↓**.
- **Enter** baja una fila y **Tab** avanza una columna. **Esc** cancela lo que estás escribiendo.
- Para pegar desde Excel, selecciona solo la primera celda de destino y pulsa **Ctrl+V**. Si seleccionas un área que admite el bloque varias veces de forma exacta, la hoja lo repetirá en toda la selección. **Ctrl+Z** deshace el pegado completo.

## 3. Autoguardado

Pulsa el contador amarillo de **celdas sin guardar**. Verás el valor anterior y el nuevo, incluso cuando una fila esté oculta por un filtro. Selecciona un cambio para ir a su celda. Usa la flecha **Revertir** junto al cambio si solo quieres recuperar ese dato.

La hoja guarda automáticamente después de confirmar una celda y dejar de editar durante unos 800 ms. **Ctrl+S** fuerza un guardado inmediato. El indicador muestra **Guardando…**, **Cambios guardados**, **Sin conexión** o **Guardado pendiente de revisión**. Las operaciones existentes se envían por lotes de hasta 1,000 filas y las altas nuevas por ciclos de hasta 20; las filas que necesitan datos obligatorios permanecen pendientes. Durante el envío de actualizaciones ordinarias de una vista sin filtros de columna, puedes seguir escribiendo y pegando en otros registros existentes. Las filas que ya están en el lote, las altas nuevas y los movimientos estructurales conservan el bloqueo hasta la confirmación. Los cambios posteriores quedan pendientes para el siguiente guardado.

Al cambiar de master, buscar, ordenar o navegar, el sistema intenta confirmar los cambios; si no puede, mantiene la hoja abierta. Los borradores se conservan en el almacenamiento de sesión de la misma pestaña y cuenta, incluso al recargarla. No es una copia de seguridad permanente: no cierres la pestaña si quedan cambios pendientes. Cuando vuelve la conexión, se reintentan las escrituras de registros existentes con su versión original. Si el servidor rechaza esa versión, revisa o exporta los cambios antes de usar **Recargar fila**, que sustituye las ediciones por la versión confirmada. Un alta cuyo resultado no pudo confirmarse no se repite automáticamente.

**Ctrl+Z / Ctrl+Y** deshacen o rehacen cambios de celdas de registros existentes durante la edición de la hoja, incluso después de autoguardar. El historial del servidor conserva las correcciones. Las altas y las acciones estructurales de fila no se eliminan mediante Ctrl+Z. **Descartar** elimina solamente los borradores que todavía no se confirmaron. Al vaciar 50 celdas o más aparece una confirmación.

## Después de la captura

Selecciona la fila y pulsa **Movimientos** para consultar sus provisiones, facturas e historial en un panel lateral. Desde el panel de Referencias o del buscador usa **Ir a la hoja** para localizar la operación. Para abrir el detalle del embarque, usa **↗** o **Ctrl+Enter**.

El botón **?** de la barra superior te orienta en cada sección y te lleva a otras tareas. Si ves **Solo lectura**, puedes buscar y filtrar. Para editar necesitas acceso al master.

### Acciones de fila y desplazamiento de celdas

En la vista de operaciones sin filtros ni ordenación, haz clic derecho en el número de fila para insertar arriba o abajo, cortar y pegar filas, recuperar SEC y Owner vacíos o eliminar una fila. Insertar una fila intermedia abre un hueco persistente sin dar de alta un embarque vacío. Eliminar retira la fila de la vista y conserva su historial; las referencias con provisiones, facturas o movimientos vinculados están protegidas. Limpiar contenido operativo conserva las columnas de identificación y activa el autoguardado después de confirmar.

Selecciona un rango y arrastra su borde azul (el pequeño control de movimiento superior) para cortar e insertar las celdas. Suelta en la misma fila o columna para desplazar los datos intermedios sin sobrescribirlos; también puedes cortar y pegar con Ctrl+X y Ctrl+V. Las columnas de identificación se mueven como fila completa. Selecciona el número de fila para mover toda la operación en la misma hoja, conservando su referencia y SEC. Administración puede mantener Alt durante el arrastre de filas completas y soltar en otro master permitido, si sus columnas son compatibles y la operación no tiene vínculos financieros o de familia. En el destino se asigna su SEC y Owner, y se conserva la referencia y el historial. Las hojas de origen Excel no se modifican.
