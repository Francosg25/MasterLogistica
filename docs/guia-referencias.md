# Tu primera referencia en MasterLogistica

En **Inicio**, abre tu master. También puedes entrar a **Referencias** y elegir a la persona responsable. Verás las mismas letras y encabezados de tu Excel.

Trabaja en **Vista de operaciones**. Si abres **Hoja de Excel**, estarás consultando el archivo original. Los cambios que guardes en el sistema dejan intacto ese archivo.

## 1. Encuentra lo que necesitas

| Quiero… | Cómo hacerlo |
| --- | --- |
| Buscar una referencia en mi master | Escribe parte de la referencia en el buscador de la hoja y pulsa **Buscar**. Usa la **×** para volver a ver todas. |
| Encontrar un dato en cualquier columna visible | Pulsa **Ctrl+F**, escribe el dato y usa **Enter** para recorrer los resultados. **Esc** te deja en la celda encontrada. |
| Ir a una columna lejana | Selecciona una celda y pulsa **Ir a columna** o **Alt+G**. Prueba con **Empresa**, **Fecha de entrega** o una letra de tu Excel. Pulsa **Enter** para ir al resultado sin cambiar de fila. |
| Ver solo las filas con la misma BU | Haz clic derecho en la BU y elige **Filtrar por…**. Quita ese filtro con la **×** junto a su nombre. Los demás filtros se conservan. |
| Buscar en todos los masters disponibles | Pulsa **Ctrl+K** y escribe la referencia. Desde su ficha puedes consultar los movimientos. |

Las pestañas inferiores permiten cambiar entre tus masters autorizados. El botón de cuadrícula a su izquierda vuelve a la selección de responsables. La barra superior reúne búsqueda, filtros, vistas, creación, acciones de edición y herramientas. Pasa el ratón por los iconos para ver su nombre. Al regresar a un master en la misma pestaña se recupera la última celda y su desplazamiento cuando la operación sigue disponible. Los filtros, el orden y los anchos se conservan mientras cambias entre masters durante la sesión. En **Mis vistas** asigna un nombre a los filtros, el orden, los anchos y la selección de columnas fijas u ocultas para reutilizarlos en este navegador. **Vista original** restaura el diseño y quita todos los filtros y el orden personalizado. Los colores del master se gestionan por separado mediante **Formato**.

En **Inicio → Resumen financiero**, pulsa **Facturas por aplicar** o **Provisiones vivas** para abrir el mismo periodo y los estados que componen el indicador. Pulsa **Ver todos** para retirar el filtro. En el listado de avisos, usa **Ir a la celda** para localizar la operación exacta; se abren las referencias sin los filtros previos para que el aviso quede visible. El distintivo .ARRASTRE es válido.

**Ctrl+K** también permite abrir secciones y masters por nombre. Escribe, por ejemplo, `factura 12345` para buscar folios, referencias o proveedores del año en curso, o `provisión RM3-0001SI26-M23-MAT` para buscar provisiones del mes actual. Puedes ajustar el periodo después.

**Ctrl+H** busca y reemplaza texto literal en Sender, Consignee, Origen, Destino y Comentarios. Puedes cambiar una coincidencia o confirmar el cambio de varias celdas visibles. Las referencias, identificaciones, fechas e importes quedan fuera del reemplazo masivo.

Para ver más filas, activa **Filas compactas**. El navegador recordará la elección. Si necesitas más espacio, usa **Ampliar master**.

## 2. Captura o corrige

- Para crear una referencia, pulsa **＋ Nueva fila** y escribe o pega tus datos. Cada master muestra 20,000 filas disponibles con SEC y Owner precargados. Son filas de captura, y únicamente se registran en la base de datos cuando capturas datos suficientes de una operación. El SEC se propone automáticamente y puedes borrarlo; el servidor confirma el número al guardar. SEC, Owner, MXG/MXT, BU y TYPE son opcionales al capturar una referencia manual. Para generar una referencia automática se necesitan BU y TYPE. Selecciona cualquier celda y pulsa **Supr** para vaciarla; el cambio se guarda automáticamente.
- Para cambiar un dato, haz doble clic o pulsa **F2**. Si prefieres reemplazarlo completo, selecciona la celda y escribe. En una lista puedes usar la flecha de la celda o **Alt+↓**.
- **Enter** baja una fila y **Tab** avanza una columna. **Esc** cancela lo que estás escribiendo.
- Para pegar desde Excel, selecciona solo la primera celda de destino y pulsa **Ctrl+V**. Si seleccionas un área que admite el bloque varias veces de forma exacta, la hoja lo repetirá en toda la selección. **Ctrl+Z** deshace el pegado completo.

### Fórmulas en la vista de operaciones

Selecciona una celda calculada. La barra junto a **ƒx** muestra la fórmula de la fila y la tabla muestra su resultado. Puedes escribir también en la celda con **F2**. Pulsa **Enter** para aplicar o **Esc** para cancelar. Si escribes un valor fijo, esa celda conserva tu captura hasta que pulses **ƒx** para recuperar el cálculo del master.

| Columna | Masters | Cálculo al cambiar los datos de la fila |
| --- | --- | --- |
| I | Los cinco | Usa día (F), mes (G) y año (H). Una fecha incompleta queda vacía. |
| Z | Andrea, Deni, Mag y Nat | Para MXN divide el importe de O entre el tipo de cambio del mes G. Para USD devuelve 0, como la plantilla. |
| AA | Andrea, Deni, Mag y Nat | Busca el transportista de R y muestra su estatus de seguridad. |
| AE | Andrea y Deni | Copia el BL de T. |

Los catálogos se leen del último libro confirmado de esa responsable, en **BD** (mes en R, tipo de cambio en S) y **SC SAF S** (transportista en B, estatus en C). Para bases anteriores se intenta leer el archivo asociado. El tipo de cambio se busca por mes, sin distinguir el año, como en la plantilla. Si falta el dato, revisa el aviso y actualiza el master desde Excel o captura el resultado manualmente. **ƒx** permite recalcular una celda tras actualizar los catálogos. Abrir la hoja no modifica en lote los importes históricos.

### Escribir tu propia fórmula

En una celda editable de texto o importe escribe `=23+32` y pulsa **Enter**. Verás **55** en la tabla y la fórmula en la barra **ƒx** al seleccionar la celda. Si la operación ya estaba guardada como texto, pulsa **F2** y luego **Enter** para calcularla. También puedes usar fórmulas en fechas si el resultado es una fecha válida. SEC, Reference y las listas de selección conservan sus reglas de captura.

- Al escribir `=` aparece el menú de funciones disponibles. Escribe parte de su nombre para filtrar en español o inglés (por ejemplo, `=SUM` o `=AVER`). Elige con el ratón o con **↑/↓ y Tab**. Se inserta el nombre de la función y el paréntesis inicial. Completa los argumentos y cierra el paréntesis antes de pulsar **Enter**. **Esc** cierra primero las sugerencias y, si lo pulsas otra vez, cancela la edición.
- Para sumar tres importes, escribe `=SUMA(O1:O3)` en Q1. Al modificar O2, se actualiza Q1. También puedes usar `=PROMEDIO(O1:O3)` o `=SI(O1>0;"Con importe";"Pendiente")`. Se admiten los nombres en inglés SUM, AVERAGE e IF y los separadores de argumentos `;` o `,`. Usa punto para los decimales.
- Para señalar celdas, escribe `=` en la barra y haz clic en la celda que quieres usar. Arrastra para seleccionar un rango. Completa la operación y pulsa **Enter**.
- Para repetir una fórmula, selecciona la celda y las de abajo y pulsa **Ctrl+D**, o arrastra el controlador de relleno. Al copiar `=O1*2` una fila hacia abajo verás `=O2*2`. Usa `$O$1` para fijar tanto la columna como la fila al copiar.
- Si la fórmula usa otras filas, trabaja con el master completo en su orden original y sin filtros. Las direcciones numéricas indican posiciones. Revisa esas fórmulas si mueves o eliminas filas. Al transferir una operación a otro master, las fórmulas entre filas o sin columnas equivalentes se transfieren como resultados fijos.

Cada fórmula admite hasta 256 caracteres y cada rango hasta 20,000 celdas. El motor admite un conjunto de funciones de Excel. Las búsquedas en BD y SC SAF S corresponden a las plantillas del master. No se ejecutan macros ni vínculos externos.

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

### Personalizar las columnas

En **Referencias → Vista de operaciones**, abre **Columnas** junto a **Formato**. Busca un encabezado por nombre o letra. Desmarca la casilla para ocultarlo y vuelve a marcarla para mostrarlo. También puedes hacer clic derecho en el encabezado y elegir **Fijar columna** u **Ocultar columna**.

- Las columnas fijas quedan a la izquierda en su orden original y conservan su letra. Cada analista puede elegirlas. La columna D empieza libre.
- Para quitar la fijación de una sola columna, elige **Liberar**. **Restaurar columnas** muestra y libera todas, conservando los filtros, anchos y colores.
- El navegador recuerda la selección de cada usuario para cada master. Al reducir la ventana, algunas columnas pueden liberarse temporalmente para dejar sitio a la captura.
- Al pegar un bloque se usan las columnas visibles en el orden de la pantalla. Los filtros de las columnas ocultas siguen activos y aparecen sobre la hoja. **Exportar CSV** incluye todas las columnas en su orden original, incluidas las ocultas.

### Cambiar el color de las celdas

Selecciona una celda o un rango de filas guardadas. Junto a la barra de fórmulas, usa el bote para el **Color de relleno** y la **A** para el **Color de letra**. Pulsa la flecha para elegir un tono o abre **Más colores…**. La franja bajo cada icono indica qué color se repetirá al pulsarlo.

Usa **Sin relleno** o **Automático** para quitar solo ese color. El autoguardado conserva ambos formatos en el master. Para personalizar una columna completa o su encabezado solo en tu navegador, usa **Formato de columna** o haz clic derecho en el encabezado.

### Consultar un cambio

En una celda de una operación guardada, haz clic derecho o pulsa **Mayús+F10** y elige **Historial de celda**. El panel muestra primero el cambio más reciente, con autor, fecha, valor anterior, valor nuevo y los cambios de relleno o color de letra. Usa **Esc** para volver a la celda. El historial usa los registros disponibles en el servidor. Las preferencias visuales del navegador, los borradores y la práctica local quedan fuera del historial.

### Revisar referencias y facturas

Los avisos de cada master en **Inicio** muestran referencias duplicadas y problemas de formato. Las fechas siguen disponibles para consulta y captura en sus columnas, sin una categoría de alertas de fechas.

En **Facturas → Aplicar pendientes en lote**, selecciona el periodo y pulsa **Ver vista previa**. Revisa los saldos por moneda y las líneas cubiertas, parciales y sin aplicar. Puedes filtrar por motivo o buscar un folio, proveedor o referencia. Los totales corresponden al lote completo. **Ver lote completo** quita los filtros de revisión antes de confirmar. Si quieres aplicar solo una referencia, escribe la referencia exacta en el formulario superior y genera una nueva vista previa.

**Posible repetición** indica que varias líneas pendientes de la misma factura comparten embarque, concepto e importe original. Comprueba si son cargos independientes. El aviso conserva ambas líneas y no modifica el reparto entre referencias distintas. La vista previa se vuelve a validar al confirmar.

### Resumen opcional de Microsoft Foundry

En una vista previa con motivos de revisión, Finanzas y Administración pueden pulsar **Explicar avisos** si el servidor tiene configurado un despliegue compatible con [Chat Completions v1 de Microsoft Foundry](https://learn.microsoft.com/en-us/azure/ai-foundry/model-inference/concepts/endpoints). Solo se envían al modelo las instrucciones de revisión y los conteos por motivo del lote completo. Se excluyen importes, nombres, folios, referencias y archivos. El asistente muestra texto y carece de acciones de escritura. Comprueba el resumen contra las líneas antes de tomar decisiones.

El administrador configura estas variables en el entorno del proceso de la API antes del arranque. Con **INICIAR_PILOTO_REAL.bat** deben estar disponibles en el entorno desde el que se inicia el lanzador. El piloto con base independiente omite el archivo `.env.native`.

| Variable | Valor esperado |
| --- | --- |
| `FOUNDRY_ENDPOINT` | URL HTTPS del recurso, como `https://mi-recurso.openai.azure.com` o `https://mi-recurso.services.ai.azure.com/openai/v1/`. |
| `FOUNDRY_DEPLOYMENT` | Nombre del despliegue de chat compatible con `max_completion_tokens`. |
| `FOUNDRY_API_KEY` | Clave del recurso proporcionada al proceso desde el gestor de secretos. Mantén la clave fuera del repositorio, el navegador y los archivos compartidos. |

Sin las tres variables la conciliación sigue disponible con sus reglas y filtros locales. El envío a Foundry se inicia únicamente al pulsar el botón y puede consumir cuota del recurso. Si la consulta falla, se conserva la vista previa para continuar la revisión.


## Centro de control financiero

**Inicio** permite abrir directamente los masters autorizados y acceder a las tareas frecuentes. Cada master muestra su número de filas con avisos; selecciona el contador para consultar el detalle de duplicados y formatos por revisar. Selecciona **Resumen financiero** para consultar las prioridades del mes contable. Cambia el mes y selecciona USD o MXN. Las monedas nunca se suman entre sí. Usa **Volver a Inicio** para regresar a los masters. Los indicadores se cargan cuando abres el resumen o consultas las referencias recientes.

- **Provisionado en el mes** muestra las altas del periodo; **Saldo de provisiones** incorpora arrastres, aplicaciones y ajustes al cierre del mes.
- **Facturado en el mes** usa los importes de las líneas en su periodo contable y base de conciliación registrada. **Conciliación del mes** es el porcentaje monetario de esas mismas líneas aplicado hasta el periodo seleccionado; no suma provisiones de otra moneda.
- **Saldo de facturas pendientes** incluye meses anteriores. La bandeja distingue líneas sin aplicar, parciales, sin referencia vinculada y sin provisión para la misma referencia, proveedor y concepto. El acceso directo **Facturas por aplicar** abre las facturas pendientes del mes seleccionado.
- **Provisiones de más de 60 días** usa la fecha de provisión, o el primer día del mes de origen cuando falta la fecha exacta. Se calcula al final del mes histórico o al día de consulta si el mes está en curso o es futuro.
- **Posibles cargos repetidos** compara líneas del mismo folio, registro vinculado, concepto e importe original en el mes. Una división equitativa entre referencias distintas no dispara este aviso. No cancela ni elimina registros.
- **Gastos del periodo** permite alternar cuenta contable y BU y consultar las facturas que forman cada importe. Usa las cuentas almacenadas desde la columna AE del consolidado. Los BU compartidos se distribuyen con la misma precisión de cuatro decimales de Métricas.
- **Pendientes por responsable** abre una consulta filtrada por analista, con búsqueda y paginación. Los conteos de facturas pendientes por responsable son líneas. Un cargo puede aparecer en más de una categoría, por lo que no deben sumarse los conteos entre avisos.

La pantalla es de consulta y respeta los roles actuales. Operación ve las provisiones de su propio master; Finanzas, Gerencia y Administración pueden consultar también los importes y pendientes de facturas. Los botones de búsqueda llevan al módulo correspondiente con la moneda y el periodo de origen; las acciones financieras conservan sus permisos actuales. El estado del periodo es informativo. No se modifica el esquema ni se requiere reiniciar la base de datos.
