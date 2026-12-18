# MasterLogistica

Aplicación de control de embarques. Incluye backend FastAPI con SQLite local y SQL Server en producción y el primer bloque de Masters en Angular 21: acceso Microsoft, consulta, filtros, alta, edición y documentos por operación.

Preparación de producción: [guía de despliegue corporativo](docs/DESPLIEGUE_EMPRESA.md), con alternativas Linux, solicitud ITPM, licencias, red de entrada/salida y diagnóstico desde las estaciones de usuarios.

La propuesta basada en las tecnologías permitidas indicadas por el usuario es **Angular + Python FastAPI + SQL Server + Microsoft Entra ID**, con código y entregas corporativas mediante JE Git. La recomendación de contenedores/AKS de la referencia recibida se refiere a aplicaciones para varias regiones; confirmar ese alcance si aplica al proyecto.

## Estado

- Referencias: nomenclatura versionada y catálogo de BU M00, M01, M19, M20, M23, M45, M46 y M65.
- Inicio con accesos a Masters, Provisiones, Facturas e Historial. Cada responsable (DENI, MAG, NAT, ANDREA y ALEXA) tiene una hoja continua con todas sus operaciones y una vista ampliada. Se conserva la propiedad y autorización de cada registro.
- Detalle: edición con control de concurrencia, pedimentos, BL, contenedores, guías y seguimiento de incidencias.
- Desarrollo local: API real, base SQLite persistente y usuario local con permisos de edición; sin Docker, servidor de base de datos ni cuenta Microsoft.
- Demostración: disponible sin credenciales, con datos ficticios y sólo lectura. No consulta ni modifica registros operativos.
- Práctica de masters: edición de ejemplos ficticios, pegado desde Excel y guardado en el navegador, sin conexión a la API. Se abre con **Practicar con el master** y se puede restablecer.
- Hoja ampliada: ocupa el espacio disponible en escritorio, con texto y filas más grandes, tamaño 100/115/130 %, filtros plegables y navegación que desplaza solo la cuadrícula.
- Finanzas: provisiones por referencia, aprobación, conciliación de facturas con varias referencias, arrastre mensual, cancelación con reversión y reporte CSV.
- Historial: usuario, fecha, acción, referencia y valores anteriores/nuevos; filtros y registros inmutables.
- Importación del consolidado XLSX con vista previa, equivalencias de compañías/proveedores, prevención de duplicados y USD AMOUNT completo. Pendientes: lectura directa de PDF/XML, cierre contable bloqueado y validación de Docker y Microsoft Entra ID en la infraestructura corporativa.

## Centro de referencias

La navegación superior conecta Referencias, Métricas, Consolidar, Provisiones, Facturas y Reporte mensual. Inicio es un índice de masters por responsable: permite buscar una hoja y abrir sus registros con un clic. **Ctrl + K** abre la búsqueda de referencias. La ficha reúne la operación, su familia de movimientos y las finanzas. Desde ella puedes crear un movimiento numerado o iniciar una provisión/factura con la referencia capturada.

Los cinco masters conservan sus columnas. La selección contiene únicamente MAG, ALEXA, DENI, ANDREA y NAT. El esquema local actual es **7**; la migración corporativa es **0011_reference_families**. Consulta [arquitectura y alcance](docs/centro-referencias.md).

## Métricas de logística

En **Métricas** puedes elegir hasta 12 meses, BU, tipo de operación, empresa y moneda. La selección inicial cubre los seis meses hasta la actividad más reciente visible para tu cuenta. El tablero muestra volumen operativo, facturación registrada, porcentaje conciliado y saldo de provisiones al cierre. Puedes cambiar el indicador de la tendencia, seleccionar un mes, filtrar desde una BU u operación en el desglose y descargar el desglose en CSV.

- **Operaciones:** una fila por operación o movimiento con fecha de embarque, sin canceladas.
- **Facturación:** se usa el periodo contable y el importe de cada línea en su moneda registrada. El total cuenta cada factura una vez, aun si contiene líneas de distintas BU. Las operaciones históricas reconocidas, como SEA IMPO, se agrupan con su código de catálogo.
- **Conciliación:** aplicaciones en moneda de la factura hasta el mes final de la selección. El saldo de provisiones incluye arrastres anteriores y se muestra en la moneda de la provisión. Facturación y pago son indicadores distintos.
- **Comparación por proveedor** muestra los importes más altos y más bajos en la moneda y el periodo seleccionados. Alterna entre lo facturado, lo aplicado a provisiones y lo pendiente de aplicar. Cada barra abre las facturas del proveedor con los filtros activos. Para confirmar pagos se requiere el registro de Tesorería.
- **Acceso:** el volumen conserva los permisos de cada master. Solo Finanzas, Gerencia y Administración ven facturación; las provisiones respetan el alcance del rol. La consulta no modifica las bases ni requiere migración.

## Inicio local con un comando

El inicio predeterminado es **directo, sin Docker ni WSL**. Requiere Python 3.11 o posterior y Node compatible con Angular 21 (`^20.19.0`, `^22.12.0` o `^24.0.0`), instalados por el canal autorizado. Node 24.13.1 es compatible.

El lock fija Rollup **4.63.4**, la versión que el usuario comprobó que carga en su equipo, e incluye las dependencias opcionales Windows y Linux. Una política diferente de Application Control debe validarse con TI; el proyecto no cambia esas políticas.

En Windows, desde la carpeta principal, ejecuta en CMD o abre con doble clic:

```bat
INICIAR_LOCAL.cmd
```

El menú reúne el arranque, el cierre, el estado, los logs y la preparación del paquete para servidor. Elige **Abrir aplicación local** para iniciar los servicios y abrir **http://127.0.0.1:4200/**. Conserva la ventana abierta. Si ya funciona tu instalación de Angular, reutiliza `node_modules`; no cambia `package.json` ni el lock para resolver Rollup. Instala dependencias con el lock solamente cuando faltan, cuando detecta un cambio posterior del lock o si solicitas `--install`.

Los locks de Python son universales: excluyen `uvloop` de Windows e incluyen `tzdata` con versión y hashes. El lanzador usa el Python instalado y, en Windows, solicita SQLAlchemy sin sus extensiones compiladas mediante su opción oficial de instalación. Conserva las dependencias que ya satisfacen las versiones fijadas; no fuerza su reinstalación. No hace falta instalar Python 3.11 ni regenerar los locks en la computadora del usuario.

Antes de iniciarlo, detén con **Ctrl+C en sus propias terminales** cualquier `npm.cmd start` o sesión de DataStage que ocupe los puertos 4200 u 8000. El control local también necesita el puerto 8317 en loopback. El lanzador informa si están ocupados y no termina procesos de otras aplicaciones.

### Desarrollo local editable (predeterminado)

Sin configuración adicional, el lanzador prepara `.venv`, inicia **la API real y Angular** y crea automáticamente **`.data/masterlogistica.db`** en la raíz del proyecto. Entras en el master local de **DENI**, con acceso de administración para seleccionar los cinco responsables, con permisos para crear y editar embarques, documentos, provisiones y facturas. Los cambios se guardan en ese archivo y continúan después de cerrar el navegador, detener la aplicación o reiniciar el equipo. La misma API aplica validaciones, control de versiones y auditoría.

Se preparan las identidades locales DENI, MAG, NAT, ANDREA y ALEXA, las ocho BU de la nomenclatura además de un proveedor de ejemplo; las tablas operativas empiezan vacías. No se necesita PostgreSQL, SQL Server ni Microsoft Entra para desarrollar en esta computadora. El catálogo de proveedores dispone de altas y cambios mediante la API local (`/docs`). Los datos locales no se publican ni se transfieren automáticamente al servidor.

`.env.native` es opcional. Si quieres cambiar catálogos o la ubicación del archivo, copia `.env.native.example` a `.env.native` y edita sus valores. Si ya tenías una `.env.native` con PostgreSQL/Entra, se conserva y sigue utilizando esa conexión: para elegir SQLite, renómbrala como respaldo y usa la nueva plantilla. No se migra ni borra la base anterior.

Para respaldar tus datos, detén la aplicación y copia `.data/masterlogistica.db` a una ubicación segura. Es una base personal: no abras el mismo archivo simultáneamente desde varias computadoras ni lo uses como base compartida por regiones. SQLite, configuración y logs están excluidos de Git y del paquete productivo.

El modo local solo admite solicitudes desde loopback y rechaza proxies y orígenes externos. `APP_ENV=production` exige SQL Server y Microsoft Entra: la identidad local no se puede activar en producción.

Para un piloto editable en una base separada, usa `INICIAR_LOCAL.cmd --database "C:\ruta\piloto.db"`. Esta sesión utiliza únicamente ese archivo SQLite y no carga la conexión de `.env.native` ni las conexiones heredadas de la terminal. La configuración y la base habitual se conservan. Detén la sesión con `INICIAR_LOCAL.cmd stop` antes de cambiar de base; el lanzador no reutiliza una sesión conectada a otro archivo. Los paquetes de demostración pueden usar esta opción desde su propio `INICIAR_PILOTO.cmd`, con referencias, proveedores, provisiones y facturas ficticios. `PilotoMasterLogistica/` queda fuera de Git.

### Piloto MasterLogistica Real

Extrae el paquete dentro de la raíz del repositorio y abre `PilotoMasterLogisticaReal\INICIAR_PILOTO_REAL.bat`. El lanzador inicia la prueba directamente con `piloto_real.db` y prepara la copia inicial incluida en el ZIP la primera vez. Para detenerlo, presiona Ctrl+C en la ventana del lanzador.

- En la web, usa **Inicio → Masters → Actualizar todos desde Excel** para cargar o actualizar los archivos asociados.
- **Datos del Excel**, en el detalle de una operación importada, muestra el archivo, la hoja, la fila y las columnas originales. Para las celdas con fórmula se muestra el valor guardado en Excel cuando está disponible.
- `BORRAR_DATOS_PILOTO_REAL.bat` solicita que escribas `BORRAR PILOTO`. El borrado definitivo vacía la base de trabajo del piloto y reinicia los consecutivos. Después puedes abrir los cinco masters vacíos y cargarlos desde Excel.

### Borrar todos los datos locales

Para empezar de cero, ejecuta desde la raíz del proyecto:

```bat
scripts\windows\BORRAR_DATOS_LOCAL.cmd
INICIAR_LOCAL.cmd
```

**El borrado es definitivo y se ejecuta sin pedir otra confirmación.** El comando detiene la sesión iniciada por el lanzador, elimina la base SQLite configurada en `.env.native` (o `.data/masterlogistica.db` por defecto) y sus archivos auxiliares. Se borran todos los registros, referencias y alias, provisiones, facturas, aplicaciones, documentos registrados, proveedores e historial. Los consecutivos empiezan de nuevo. Al iniciar se crean los cinco masters vacíos y el proveedor de ejemplo, con los catálogos vigentes.

Conserva el código, las dependencias, la configuración y los Excel originales. Si iniciaste la API manualmente, ciérrala primero con Ctrl+C. Este comando solo limpia SQLite local; no borra PostgreSQL. En Linux/macOS se usa `python scripts/local_dev.py reset`. Si usas otro Python autorizado, admite el mismo argumento `--python` del inicio local.

### Arranque manual, similar a DataStage

Primera instalación, desde la raíz en CMD (Python 3.13 es un ejemplo compatible):

```bat
py -3.13 -m venv .venv
set "DISABLE_SQLALCHEMY_CEXT=1"
.venv\Scripts\python.exe -m pip install --require-hashes --no-binary=sqlalchemy --no-cache-dir -r backend\requirements.lock
set "DISABLE_SQLALCHEMY_CEXT="
cd frontend
npm.cmd ci
```

Después, en una terminal situada en `MasterLogistica\backend`:

```bat
..\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-proxy-headers
```

En otra terminal situada en `MasterLogistica\frontend`:

```bat
npm.cmd start
```

Abre **http://127.0.0.1:4200/**. Conserva ambas terminales abiertas. **MasterLogistica no necesita `app.worker`**: actualmente sus operaciones se ejecutan en la API. Si usas el lanzador, este abre ambos procesos por ti. El arranque manual toma las variables del entorno y un posible `backend/.env`; sin ellas usa SQLite local. El lanzador toma exclusivamente `.env.native` para la configuración de la aplicación y descarta conexiones corporativas heredadas del entorno.

Para un Python autorizado que ya contenga las dependencias:

```bat
INICIAR_LOCAL.cmd --python "C:\ruta\aprobada\python.exe" --skip-install
```

Las instalaciones iniciales requieren acceso a npm y al repositorio Python o a sus espejos corporativos. `--skip-install` comprueba los paquetes y evita instalarlos. Los bloqueos de Application Control deben resolverse mediante TI.

### PostgreSQL de desarrollo (opcional)

Para mantener una instalación de desarrollo en PostgreSQL, usa una base autorizada y define en `.env.native`:

```dotenv
APP_ENV=development
AUTH_MODE=entra
DATABASE_URL=postgresql+psycopg://masterlogistica_app:PASSWORD@HOST:5432/DEVELOPMENT_DATABASE
ENTRA_TENANT_ID=ID-DEL-TENANT
ENTRA_API_CLIENT_ID=ID-DE-LA-API
ENTRA_FRONTEND_CLIENT_ID=ID-DE-LA-SPA
ENTRA_ALLOWED_CLIENT_IDS=["ID-DE-LA-SPA"]
COMPANY_CODES=["MXG","MXT"]
BUSINESS_UNITS={"M01":"M01","M19":"M19","M23":"M23","M45":"M45","M46":"M46"}
```

Completa los identificadores y credenciales reales por el canal autorizado. El DBA prepara el esquema o proporciona `MIGRATION_DATABASE_URL` con un rol separado. El lanzador aplica Alembic si recibe esa identidad y la retira antes de iniciar la API. Aprovisiona los usuarios como indica **Configuración de acceso y catálogos**. Nunca uses una base operativa para pruebas locales.

SQLite permite desarrollar sin instalar un servidor de base de datos. Para verificar el motor de producción, usa [la configuración de SQL Server](docs/DESPLIEGUE_EMPRESA.md#sql-server-en-producción) con una base de pruebas dedicada.

### Demostración opcional

```bat
INICIAR_LOCAL.cmd --demo
```

Abre la pantalla de acceso con **Ver demostración** y **Practicar con el master**. La demostración es de solo lectura y la práctica guarda ejemplos únicamente en el navegador. Ambas siguen separadas de la API y de la base SQLite. Para trabajar con datos locales persistentes, inicia sin `--demo`.

### Detener y revisar

```bat
INICIAR_LOCAL.cmd stop
INICIAR_LOCAL.cmd status
INICIAR_LOCAL.cmd logs
```

También puedes detenerlo con Ctrl+C en la ventana de inicio. El cierre usa los procesos de la sesión creada desde esta carpeta; no busca ni termina procesos por nombre. No borra la base, `.env.native` ni `.env`. Los logs se guardan en `.local-dev/`, excluido de Git, y el visor oculta las credenciales de la configuración.

Opciones: `--no-browser` evita abrir el navegador; `--timeout 300` amplía la espera de salud, entre 10 y 600 segundos. `--install` vuelve a instalar dependencias con los locks. Angular conserva la recarga automática al editar el frontend. En Linux se utilizan las mismas acciones:

```sh
python3 scripts/local_dev.py start --no-browser
python3 scripts/local_dev.py status
python3 scripts/local_dev.py stop
```

### Docker opcional

Solo si Docker está autorizado y su motor Linux y Compose v2 funcionan:

```bat
INICIAR_LOCAL.cmd --mode docker
INICIAR_LOCAL.cmd stop --mode docker
INICIAR_LOCAL.cmd status --mode docker
INICIAR_LOCAL.cmd logs --mode docker
```

Este modo utiliza los cuatro servicios de `compose.yaml`: PostgreSQL, migración, API y web. Crea `.env` solo si falta y conserva las contraseñas existentes. Comprueba los puertos 5432, 8000 y 4200, prepara imágenes, aplica migraciones y espera a la API y la interfaz. La primera construcción puede tardar varios minutos. Los siguientes inicios reutilizan imágenes si no cambian código y configuración. `--rebuild` fuerza la reconstrucción. La interfaz de este modo está compilada; vuelve a iniciar para incorporar cambios.

El lanzador opera únicamente el contexto Docker local y los contenedores de esta carpeta. Al detener usa `compose stop`: conserva el volumen PostgreSQL y sus registros. No cambia Hyper-V, firewall, permisos de `docker.sock` ni políticas de seguridad.

Los problemas corporativos anteriores sí pueden reaparecer si se elige Docker:

| Antecedente | Aplicación a MasterLogistica |
| --- | --- |
| Docker Desktop dentro de una VM Windows sin virtualización anidada | Puede impedir el arranque del motor. El inicio directo no utiliza ese motor. Docker Engine directamente en Linux no necesita WSL2 ni una VM adicional para sus contenedores Linux. |
| Firewall o proxy bloqueando Docker Hub | Puede bloquear las imágenes también en Linux. TI debe validar registro, autenticación, descargas, proxy y certificados; los tres dominios de un ticket previo no garantizan cobertura actual. El inicio directo puede requerir npm y Python al instalar dependencias. |
| Permisos de `docker.sock` | Afectan al modo Docker. No usar `chmod 666`: el acceso al daemon permite operaciones de alto privilegio. TI debe definir quién despliega y con qué permisos. |
| Aprobaciones y licencia | Revisar con TI el uso corporativo de Docker Desktop y su licencia. Un despliegue con Engine en Linux cambia los componentes necesarios, pero mantiene las autorizaciones corporativas de red, servicios y acceso. |
| Solicitud ITPM para descargas | Preparar una solicitud específica de MasterLogistica: propósito, componentes, software y destinos. Engine de código abierto, pulls anónimos y Linux no sustituyen la autorización de red. |
| Funciona en el servidor pero no desde otra estación | Comprobar listener, proxy, DNS, TLS, rutas y firewalls. El Compose actual publica en `127.0.0.1` para uso local; producción necesita una entrada HTTPS corporativa. Un timeout no demuestra por sí solo que `ufw` sea la causa. |

Para producción en Linux con el clúster corporativo, se debe preparar una configuración de despliegue separada: API como servicio, frontend compilado servido por el proxy web, HTTPS, Entra y conexión al endpoint SQL Server autorizado. Docker es una opción de empaquetado. El `compose.yaml` actual incluye una base local y no debe usarse sin adaptar para apuntar al clúster. El lanzador nativo está limitado a desarrollo y no instala servicios de producción.

Referencias oficiales: [Docker Desktop en VM/VDI](https://docs.docker.com/desktop/setup/vm-vdi/), [permisos en Linux](https://docs.docker.com/engine/install/linux-postinstall/), [licencia de Desktop](https://docs.docker.com/subscription-billing/desktop-license/) y [lista de acceso de red](https://docs.docker.com/desktop/enterprise/allow-list/).

Las comprobaciones del lanzador cubren migraciones, reutilización, puertos ocupados, propiedad de servicios, cierre de sesión, demostración y ocultación de credenciales. La ejecución con Windows corporativo y Entra debe validarse en ese entorno. CI incluye pruebas del lanzador en Windows/Linux y del proxy HTTPS nativo. La comprobación Docker es opcional mediante ejecución manual del workflow.

## Despliegue Linux sin Docker

El perfil productivo está en [deploy/linux/README.md](deploy/linux/README.md). Incluye servicio systemd, Nginx HTTPS, configuración de salida por proxy, cuentas de SQL Server separadas, comprobaciones y activación de entregas versionadas.

Desde Windows, `scripts\windows\PREPARAR_ENTREGA.cmd` construye Angular en producción y prepara el paquete del servidor. En Linux, `python3 scripts/build_release.py` hace lo mismo. El servidor recibe la interfaz compilada: no necesita Node, Angular CLI ni Docker. Se puede incluir un wheelhouse Linux para instalar Python sin acceso a Internet.

`deploy/linux/configure.py` genera la configuración a partir del nombre DNS asignado. TI configura el endpoint de SQL Server, los dos usuarios, la CA, el certificado HTTPS y Entra. La instalación conserva los secretos existentes; la activación comprueba las conexiones, aplica Alembic con el rol migrador y espera la disponibilidad de la API. `scripts/check_deployment.py` permite comprobar HTTPS y configuración pública Entra desde una estación autorizada.

La API acepta encabezados de proxy solo de direcciones individuales configuradas y permanece en loopback. Microsoft ODBC Driver 18 valida el certificado y el nombre de SQL Server. `INICIAR_LOCAL.cmd` usa SQLite como opción predeterminada.

## Arranque manual con Docker

Requisitos: Docker Engine en Linux o Docker Desktop autorizado en Windows, con contenedores Linux y Compose v2. Para generar la configuración inicial, Python 3.11+.

Desde la carpeta del repositorio, sólo en la primera instalación:

```powershell
py -3.13 scripts/configure_local.py
```

Si ya existe `.env`, conserva ese archivo y sus contraseñas. El script no lo sobrescribe.

Para construir e iniciar los servicios:

```powershell
docker compose up --build -d
```

Abre **http://127.0.0.1:4200**. Puedes seleccionar **Ver demostración** para revisar la interfaz. Documentación de la API en desarrollo: http://127.0.0.1:8000/docs.

Para revisar el estado:

```powershell
docker compose ps
```

## Frontend sin Docker

Requiere Node compatible con Angular 21: `^20.19.0`, `^22.12.0` o `^24.0.0`. Node **24.13.1** está dentro de ese rango.

```powershell
cd frontend
npm.cmd ci
npm.cmd start
```

Abre **http://127.0.0.1:4200**. Las llamadas `/api` se dirigen a `127.0.0.1:8000`. Puedes entrar en la demostración aunque el backend no esté iniciado, pero el proxy mostrará errores al consultar la configuración. Usa el lanzador predeterminado para iniciar también el servicio de configuración de la demo. Si ya tienes el servicio `web` de Docker usando el puerto 4200, detenlo con `docker compose stop web` desde la raíz antes de iniciar Angular.

## Configuración de acceso y catálogos

El perfil corporativo (`AUTH_MODE=entra`) necesita dos registros de Entra: API y SPA. En `.env` para Docker o `.env.native` para el inicio directo, configura `ENTRA_TENANT_ID`, `ENTRA_API_CLIENT_ID`, `ENTRA_FRONTEND_CLIENT_ID` y `ENTRA_ALLOWED_CLIENT_IDS` (arreglo JSON que incluya el ID de la SPA). La API espera tokens v2 y el permiso delegado `access_as_user`.

Registra **http://127.0.0.1:4200/** como URI de redirección de tipo **Single-page application**. Si usas `localhost`, registra también **http://localhost:4200/**. La URL debe coincidir con la que abras. La SPA no usa secretos de cliente.

`Empresa` ofrece sólo **MXG** y **MXT** en masters y facturas. Los datos históricos y una configuración anterior no amplían esta lista. Las operaciones ofrecen los 14 códigos de la nomenclatura: las variantes AIR IMPO, AIR EXPO, SEA IMPO, SEA EXPO, LAND IMPO y LAND EXPO se reconocen como AI, AE, SI, SE, LI y LE. Los textos desconocidos se conservan en sus registros para corregirlos, pero no se convierten en nuevas opciones. Las BU permitidas son M00, M01, M19, M20, M23, M45, M46 y M65. Se pueden personalizar sus descripciones desde un JSON, por ejemplo `{"M01":"Descripción interna"}`:

```powershell
py -3.13 scripts/configure_business_units.py ruta\catalogo.business-units.json
docker compose up -d --force-recreate api
```

Mantén los catálogos reales fuera de Git. El administrador inicial se aprovisiona con el comando `python -m app.cli` utilizando las credenciales del proceso de migración. Por ejemplo, desde la raíz, sustituyendo los valores de ejemplo por la identidad aprobada:

```powershell
docker compose run --rm migrate python -m app.cli "OBJECT-ID-DEL-USUARIO" "admin@example.com" "Administrador"
```

Los demás usuarios y proveedores se administran mediante los endpoints de Fase 2. Un usuario necesita un código de analista y un contador inicial verificado para crear referencias. No asignes códigos ni consecutivos sin contrastarlos con el registro operativo existente.

## Roles y separación de masters

El acceso requiere una identidad Microsoft Entra válida y un usuario local activo, aprovisionado por administración. El rol se toma de la base de datos; no se elige al iniciar sesión ni se acepta desde el navegador.

| Rol | Consulta de masters | Modificación de datos operativos |
| --- | --- | --- |
| Operaciones (`OPERATOR`) | Su propio master con todos sus tipos de operación | Alta y edición de registros propios |
| Gerencia (`MANAGER`) | Un master por cada responsable autorizado | Sólo lectura |
| Finanzas (`FINANCE`) | Registros propios según el alcance actual | Sin alta ni edición operativa; los permisos de provisiones se gestionan por separado |
| Super Admin (`SUPER_ADMIN`) | Un master por cada responsable autorizado | Edición y administración de usuarios; puede crear en el master seleccionado |

La interfaz carga los embarques al abrir el master de un responsable. Las rutas `/masters/shipments` y `/masters/summary` aceptan `owner_id` y un filtro opcional `operation_code`. La hoja usa `sheet=true` en `/masters/shipments` con un responsable obligatorio para recibir sus resultados filtrados y ordenados en una sola consulta. Operaciones conserva el acceso a sus registros; Gerencia y Administración pueden consultar los responsables autorizados. Sólo Administración puede crear registros para otro responsable; la referencia y su consecutivo se generan con el código del dueño seleccionado, mientras la auditoría registra al usuario que realizó el alta.

Los códigos de analista 1–5 identifican a los integrantes de logística en el catálogo. Las cinco identidades de la demostración son ficticias; las cuentas reales deben aprovisionarse con sus códigos verificados. Los endpoints generales de embarques mantienen la consulta consolidada autorizada para Gerencia y Super Admin.

## Verificación

Configuración local editable: **239 pruebas de backend aprobadas**, incluidas **38 pruebas locales sobre SQLite**, y **29 pruebas de lanzadores/configuración**. Compilación Angular de producción y **42 casos existentes de navegador** aprobados; además, una prueba completa usa Uvicorn + Angular reales para crear, editar y recuperar los datos desde otra sesión de navegador, sin API simulada. El inicio/cierre del lanzador nativo también se comprobó con la base persistente.

La entrega Linux se construyó y se revisó que excluyera bases SQLite y secretos. **39 pruebas específicas de PostgreSQL nativo** quedan pendientes de la base aislada configurada en CI. Estas pruebas locales no certifican Entra, el clúster ni las políticas del Windows corporativo.

Para repetir la prueba completa de inicio local, con las dependencias de backend y frontend instaladas, ejecuta desde `frontend`: `npx playwright test --config playwright.local.config.ts`. Usa una base temporal y requiere los puertos 4200/8000 libres. `LOCAL_TEST_PYTHON` permite indicar el Python que tiene los paquetes del backend; por defecto usa `python`.

Frontend:

```powershell
cd frontend
npm.cmd run build
npx.cmd playwright install chromium
npm.cmd test
```

Los casos de hoja de cálculo incluyen edición, pegado, conflictos, navegación rápida y permisos. Los casos financieros se ejecutan también sobre SQLite local; la validación específica del motor PostgreSQL se mantiene separada.

Las pruebas de Masters usan un punto de entrada exclusivo de pruebas y respuestas simuladas. La prueba de acceso comprueba el bundle de producción y la demostración con el proveedor de autenticación real, sin iniciar sesión contra Microsoft. El build normal y el Dockerfile no incluyen el proveedor de pruebas.

Backend:

```powershell
python -m pip install --require-hashes -r backend/requirements-test.lock
cd backend
python -m pytest -q
```

Las pruebas históricas de PostgreSQL usan una base desechable cuyo nombre termina en `_test`, con `TEST_DATABASE_URL` y `TEST_ADMIN_DATABASE_URL` separados. Su preparación elimina el esquema de esa base de pruebas. Las [pruebas de SQL Server](deploy/linux/README.md#pruebas-del-perfil-sql-server) usan su propia base desechable y dos cuentas de prueba.

El arranque de contenedores y el SSO real deben verificarse antes del piloto. Los workflows de GitHub Actions están preparados, pero su ejecución depende de que la cuenta permita iniciar runners.

## Vista de demostración

La interfaz usa una hoja de cálculo como área principal: fondo blanco, tipografía del sistema, encabezados fijos y columnas separadas para cada dato que se desplazan juntas horizontalmente. El master se carga automáticamente al seleccionar al responsable. La demostración integrada sigue siendo de solo lectura; un piloto con base SQLite independiente permite la edición y conciliación de datos ficticios.

La presentación para México utiliza una mesa de trabajo blanca y navegación horizontal. Inicio muestra un índice de archivos con las columnas propias de cada master; los saldos y pendientes ocupan un pie de consulta. Las tablas aprovechan el ancho completo. El gris alabastro distingue controles y superficies secundarias, y el azul identifica acciones y enlaces. `frontend/src/styles.css` es la entrada única: importa `base.css`, `workspace.css` y finalmente `design-system.css`. Así, una sesión local que ya estaba abierta recibe el tema completo al actualizar los estilos. Los iconos SVG locales están en `icon.component.ts`. Se respetan las preferencias de movimiento reducido, contraste alto y transparencia reducida. El acceso por teclado incluye **Ir al contenido**. Consulta el [sistema visual y sus capturas](docs/diseno-corporativo-mx.md).

El master mantiene las filas como área principal incluso en ventanas de 1280 × 600. La barra superior conserva selección de responsable, filtros plegables y edición de celdas. Las fuentes son las del sistema y los iconos se incluyen en la aplicación.

## Columnas y captura por responsable

Cada master usa las columnas de su propia hoja «Master template», independientemente del tipo de operación del embarque. Al seleccionar al responsable se cargan su tabla y su formulario de **Nuevo embarque** y detalle. Los encabezados y las letras conservan el orden del Excel; la referencia se desplaza junto con las otras columnas.

| Master | Campos de captura | Campos particulares, entre otros |
| --- | ---: | --- |
| DENI | 51 | Seguimiento marítimo, expediente, garantía, peso y tipo de contenedor |
| MAG | 32 | Comentarios, número y monto de claim, usuario y seguimiento |
| NAT | 34 | Estatus, factura de exportación y seguimiento de reportes |
| ANDREA | 47 | Seguimiento marítimo y reclamaciones por daño |
| ALEXA | 41 | Factura, peso, bultos, PFA, solicitante, piezas, cotización y NP |

- Las columnas de negocio se pueden editar en celdas o en el detalle. Cada master ofrece 20,000 filas de captura con SEC y Owner sugeridos. Owner se puede editar y ambos se pueden borrar. El SEC se confirma automáticamente al guardar, sin modificar su consecutivo interno. La cuenta responsable del registro sigue siendo la seleccionada al crear; escribir otro texto en Owner no transfiere registros entre cuentas.
- En registros nuevos, **Reference** permite captura manual. Vacía genera la referencia con la BU y el tipo de operación indicados; proceso, año y departamento están en **Opciones de referencia automática**. **MXG MXT** ofrece MXG/MXT y **TYPE** las 14 operaciones de la nomenclatura (AE, AI, SE, SI, LI, LE, PI, PE, VI, VE, A3, F4, F5 y R1), con BU M00, M01, M19, M20, M23, M45, M46 o M65. Currency ofrece MXN/USD e I/O ofrece I/O. Los valores históricos siguen visibles hasta corregirlos.
- Owner, Week, Day, Mth., Year e I/O tienen valores iniciales cuando se puede derivarlos del registro; la captura de esos campos prevalece, incluido vaciarlos. SEC, Owner, Empresa, BU y TYPE pueden quedar vacíos al capturar una referencia manual; una referencia automática requiere BU y TYPE. Las filas precargadas se dibujan bajo demanda y no cuentan como operaciones hasta registrar datos. El servidor reserva el consecutivo interno al guardar; una operación fallida no consume el consecutivo. Después de 9999 continúa con 10000, sin reiniciarse. Los datos financieros capturados como texto en el master no crean provisiones ni facturas.
- Se excluyen únicamente la clave auxiliar oculta A y la celda auxiliar TODAY() de los masters marítimos. No se ejecutan fórmulas Excel. Los archivos fuente se usan para definir la estructura; esta actualización no importa sus movimientos.
- Los campos adicionales se guardan en `shipments.master_data` y las actualizaciones parciales conservan los demás valores. El historial identifica cada columna modificada. Los campos operativos de versiones anteriores siguen visibles y pueden modificarse o vaciarse.

El departamento es opcional y comienza en **Sin asignar**, también al generar referencias. Por ejemplo, con departamento MAT se genera `RM3-0001LI26-M23-MAT`; sin departamento, `RM3-0001LI26-M23`. Completar, cambiar o vaciar el departamento de un registro existente conserva su referencia; la referencia sigue teniendo su propia edición manual.

Los códigos de analista de la nomenclatura son **MAG=1, ALEXA=2, DENI=3, ANDREA=4 y NAT=5**. El esquema local 5 y la migración PostgreSQL `0009_optional_department` corrigen las cuentas identificadas exactamente por esos cinco nombres de master, conservando sus ID, permisos y registros. Las cuentas corporativas con otros nombres mantienen el código asignado expresamente durante su aprovisionamiento; la migración no deduce identidades por nombre de pila. Si un código está ocupado por otra cuenta o un nombre de master identifica a dos cuentas, la actualización se revierte para revisar esa asignación, sin reasignar cuentas ajenas.

Los textos y las claves históricas de referencias se conservan. Reconocer datos de una referencia sin departamento no rellena ni elimina ceros en su clave de búsqueda. Las referencias con y sin departamento, y sus diferentes sufijos, continúan siendo distintas. Los consecutivos nuevos respetan el contador de la cuenta y los números ya utilizados con su código de analista, incluso en referencias anteriores guardadas como alias o pertenecientes a otra cuenta antes de corregir la numeración.

La sesión de demostración y la sesión local muestran **Usuario de pruebas** con iniciales **UP**. Los nombres de los cinco masters se conservan en su selector.

El esquema local 6 y `0010_automatic_sec` completan SEC vacíos en registros anteriores: conservan el SEC capturado, recuperan el consecutivo existente cuando se conoce y asignan los faltantes en orden de creación a partir del mayor número reservado. Las referencias y su historial financiero conservan sus vínculos.

`backend/app/master_layouts.json` define las cinco estructuras; `/references/catalogs` las entrega a la interfaz. `frontend/public/master-layouts.json` es el espejo para demostración y práctica; una prueba comprueba que coincidan. Las pruebas usan datos ficticios y no contienen los libros originales.

## Edición del master

### Captura en filas nuevas

En **Referencias → Vista de operaciones**, elige **＋ Nueva fila**, pulsa **Ctrl y más** o presiona **Espacio** en la última fila con datos. La selección queda en Referencia. Si ya estás escribiendo, Espacio inserta un espacio en el texto. También puedes seguir bajando con las flechas, confirmar una edición con Enter o usar Tab desde la última columna. Al desplazarte y pegar desde Excel aparecen más filas, incluso en un master vacío.

1. Pega un bloque o captura las celdas. El pegado respeta las columnas del master y omite SEC. El límite por pegado es de 1 MB y puedes preparar hasta 10,000 filas nuevas antes de guardar. Para actualizar libros completos usa **Actualizar todos desde Excel** en Inicio.
2. Completa **Empresa**, **BU** y **Operación** en las columnas de la hoja. Una referencia compatible completa los datos que se pueden leer de su nomenclatura. Para generar una referencia, deja su celda vacía. El proceso predeterminado es RM y el año se toma de Year, SHIP DATE o el año en curso, en ese orden.
3. Pulsa **Ctrl+S**. Si falta un campo obligatorio, la selección va a esa celda. Al guardar, el servidor asigna SEC y el conteo incluye la operación. Para vaciar una fila pendiente, selecciona su número y pulsa Supr.
4. Si el servidor rechaza una fila, corrígela y vuelve a guardar. Las altas ya confirmadas se conservan. Si se pierde la conexión durante un alta, exporta tus cambios y verifica en el master si se registró antes de volver a capturarla.

La captura requiere permiso para crear en el master elegido. **Hoja de Excel** conserva el archivo importado en modo de consulta. Los cambios se guardan en la aplicación y el archivo original se conserva intacto.

### Atajos de hoja

La [guía rápida para las analistas](docs/guia-referencias.md) explica cómo buscar, capturar y revisar una referencia. Usa **?** en la barra superior para consultar las tareas disponibles en cada sección.

- **Ir a columna** o **Alt+G** abre la fila completa. Busca por letra, encabezado, nombre en español o valor. Usa las flechas y Enter para saltar al campo. **Filas compactas** conserva la preferencia en el navegador.
- Haz clic derecho o pulsa **Mayús+F10** sobre una celda para filtrar por el dato guardado. Quita un filtro con su **×**. En celdas con catálogo, **Alt+↓** abre la lista.
- El contador de cambios permite consultar y revertir una celda, incluidos sus cambios de color. **Ir al dato faltante** localiza campos obligatorios en filas nuevas antes del guardado.

- Edita el valor desde la barra superior. Enter confirma y baja una fila. Escape cancela. En una columna de fecha, **Ctrl y punto y coma** inserta la fecha de hoy.
- Arrastra el cuadro azul de la esquina inferior derecha hacia abajo para copiar un valor. Selecciona dos enteros, como 10 y 12, y arrastra para continuar con 14, 16 y 18. Referencia y SEC quedan fuera del relleno por arrastre.
- Para repetir un dato o bloque, selecciona un rango que sea múltiplo exacto de sus filas y columnas y pega con **Ctrl+V**. Para pegar una sola vez, selecciona la celda de inicio. Haz doble clic en el borde derecho del encabezado para ajustar el ancho al contenido.
- **Ctrl+Fin** va al último renglón con datos. La selección de toda la hoja y de columnas completas excluye las filas vacías del final.

- La vista normal reúne navegación, selección del responsable y acciones en una cabecera compacta. El navegador dibuja las filas cercanas a la vista y **Ampliar master** aprovecha más espacio de la ventana.
- Selecciona una celda editable y escribe para reemplazar su contenido. Una flecha confirma lo escrito y cambia de celda. Usa doble clic, **F2** o **Editar celda** para abrir el valor actual. **Enter** baja una fila y **Mayús+Enter** sube una fila. Ambos confirman la edición en curso. Tab avanza de columna y Escape cancela la edición. Las celdas de operación, empresa, moneda e I/O ofrecen opciones de catálogo.
- Mantener una flecha mueve la selección y desplaza únicamente el interior de la hoja. La celda activa permanece visible junto a su encabezado. **Ctrl+flecha** va al extremo del bloque de datos o salta un hueco hasta el siguiente dato. Si no hay más datos en esa dirección, va al borde. **Ctrl+Mayús+flecha** amplía o reduce el rango con el mismo salto y conserva la celda de inicio. Inicio/Fin van al extremo de la fila y Ctrl+Inicio/Ctrl+Fin a los extremos de la hoja. RePág/AvPág desplazan la selección una pantalla.
- Las columnas **Referencia**, **BU**, **Tipo de operación** y **Empresa** admiten edición y pegado. Owner también admite edición y borrado; SEC admite borrado. Ctrl+Enter o el botón ↗ abre el detalle del embarque, donde también se puede modificar su identificación.
- Mayús+flecha amplía el rango una celda y Mayús+clic selecciona hasta la celda elegida. Ctrl+C copia el rango; Ctrl+V pega desde Excel. Las fechas aceptan `dd/mm/aaaa`, `d-m-aaaa` o `aaaa-mm-dd`. Los valores de estado y proveedores se pueden pegar aunque no existan en una lista. Tipo de operación, empresa, moneda e I/O validan las opciones del catálogo; LAND IMPO, por ejemplo, se reconoce como LI. Las BU corresponden al catálogo de nomenclatura de ocho códigos. Los errores de fecha o de tamaño de rango conservan el pegado sin aplicarlo parcialmente.
- **Guardar cambios** o Ctrl+S envía los cambios pendientes. **Deshacer** o Ctrl+Z revierte ediciones aún no guardadas. **Descartar** elimina los cambios pendientes tras confirmar. Salir, actualizar, cambiar de master, filtrar u ordenar solicita confirmar si hay ediciones pendientes.
- Cada fila se guarda con control de versión. Si una fila falla, se conservan sus cambios y los de las filas aún no enviadas. Los conflictos y los guardados sin confirmación requieren **Recargar fila** antes de volver a editar esa fila. El conjunto de filas no es una transacción única.
- Cada columna se modifica de manera independiente. La BU ofrece los ocho códigos de la nomenclatura; la empresa ofrece MXG/MXT y la referencia admite captura manual. Corregir la referencia conserva el mismo embarque, sus documentos, provisiones, facturas e historial. Las referencias anteriores siguen localizándolo; la clasificación de transporte se actualiza al cambiar la operación. Todas las columnas de datos se desplazan juntas: Referencia/D no queda congelada. Las flechas avanzan una sola celda y mantienen visibles la selección y su encabezado, conservando las letras de origen de cada master.
- **Nuevo embarque** genera la referencia mediante el servidor. Abrir una referencia permite consultar o editar su detalle, incidencias y documentos.
- **Exportar hoja CSV** descarga todas las filas que cumplen los filtros activos, incluidos los cambios pendientes. Se neutralizan valores que Excel podría interpretar como fórmulas. La carga del consolidado de facturación se realiza en su sección dedicada.

- **Ctrl+F** busca en toda la hoja con los filtros activos, incluidos los cambios pendientes. Enter o F3 avanza, Mayús+Enter o Mayús+F3 retrocede y Escape devuelve el foco a la hoja.
- **Ctrl+G** o un clic en la dirección de la celda abre **Ir a celda**. Escribe una dirección como `AF1500` y pulsa Enter para saltar a esa fila con el orden y los filtros activos.
- **Arrastra con el mouse** para seleccionar un rango; al acercarte al borde, la hoja se desplaza. Junto al contenido de la celda aparecen el tamaño del rango, el recuento de celdas con datos y, si hay números, su suma, promedio, mínimo y máximo. El cálculo incluye los cambios aún sin guardar.
- Haz clic en el número de fila o en la letra de columna para seleccionar toda esa fila o columna. Desde una celda, **Mayús+Espacio** selecciona su fila, **Ctrl+Espacio** su columna y **Ctrl+A** toda la hoja.
- **Ctrl+D** rellena con la primera fila del rango; **Ctrl+R**, con su primera columna. El relleno valida el bloque completo y omite Referencia y SEC; **Ctrl+Z** deshace y **Ctrl+Y** (o Ctrl+Mayús+Z) rehace antes de guardar. **Herramientas** muestra las acciones y sus atajos.
- Haz clic en el nombre de una columna para ordenar y vuelve a pulsarlo para invertir el orden. La letra sigue seleccionando la columna. También puedes ordenar desde **Herramientas** o elegir la dirección en **Más filtros → Ordenar por**. El orden se aplica a todos los resultados filtrados. SEC y fechas se ordenan por su valor y los campos de captura libre por su texto.
- Selecciona una celda o un rango y elige **Color de relleno**. Para quitar el color, elige **Sin relleno**. Pulsa **Guardar cambios** para guardar el formato en el master.

Los registros modificados permanecen visibles hasta actualizar o volver a aplicar los filtros.

![Master por responsable con datos de prueba locales](frontend/docs/masters-preview.png)

Los tipos de operación y estados se guardan aunque no pertenezcan a una lista; también se conservan los nombres de transportista y naviera escritos a mano. Elegir después un proveedor conocido restablece su vínculo de catálogo.

## Actualizar los masters desde Excel

En **Inicio → Masters**, pulsa **Actualizar todos desde Excel** para aplicar la versión guardada de cada archivo asociado. El resumen muestra las filas agregadas, actualizadas, sin cambios y por revisar. Si un archivo falla, reinténtalo desde el resumen. Si el libro tiene varias hojas compatibles, elige cuál aplicar.

Las filas con datos aparecen en **Vista de operaciones**, con el orden y SEC del Excel. El archivo, la hoja, la referencia y el SEC de origen permiten identificar cada fila, incluso cuando hay referencias repetidas. Cada fila conserva los valores visibles y cada operación existente mantiene su identidad y vínculos. Si una fila coincide con varias operaciones y el archivo no permite identificarla, se incorpora como un registro independiente.

**Hoja de Excel** abre la copia guardada con todas las columnas originales y respeta las filas ocultas del archivo. Usa **Mostrar filas ocultas** para consultar la hoja completa. En **Vista de operaciones** puedes editar los embarques. Las ediciones web se conservan mientras la celda correspondiente del Excel siga igual. Volver a actualizar un master sincronizado con la versión anterior incorpora las filas que estaban por revisar.

El importador omite las filas de **Master template** que solo tienen los valores de plantilla conocidos de MAG, ALEXA o NAT. Conserva las filas con una referencia o con otros datos en las columnas de la hoja. Mientras la API siga en ejecución, puede reutilizar la lectura de un libro que conserva exactamente el mismo contenido y vuelve a compararlo con la base actual.

**Datos del Excel** muestra las columnas originales y los últimos valores guardados de las fórmulas. Los encabezados se reconocen en español e inglés aunque cambien de orden. Para encabezados repetidos como BL, conserva las posiciones T y AE del formato original o usa títulos distintos.

### Actualizar desde un Excel compartido

Crea `masters-excel.json` junto a `INICIAR_LOCAL.cmd`. Usa una ruta absoluta por master y reinicia el piloto o la API para cargar la configuración.

```json
{
  "DENI": "X:/Carpeta compartida/MASTER REFERENCE 2025 draft Deni.xlsx"
}
```

Puedes agregar `MAG`, `NAT`, `ANDREA` y `ALEXA` con sus archivos. Si la API se ejecuta como servicio de Windows, usa la ruta UNC con el servidor y el recurso compartido, por ejemplo `//SERVIDOR/RECURSO/Carpeta/archivo.xlsx`. La cuenta que ejecuta la API necesita acceso de lectura. Una instalación que administra su configuración por variables de entorno puede usar `MASTER_EXCEL_SOURCES` con el mismo JSON.

## Provisiones, facturas e historial

El menú principal incorpora **Provisiones**, **Facturas** e **Historial**. La demostración incluye ejemplos financieros ficticios de octubre de 2026 y continúa siendo de solo lectura.

En **Facturas** y **Provisiones**, un clic en el encabezado de un importe ordena de mayor a menor y otro clic invierte el orden. También puedes ordenar por fecha y por folio o referencia. El orden abarca todos los resultados de la consulta y vuelve a la primera página. Usa **Moneda → MXN o USD** y **Consultar** para comparar importes de una sola moneda; la tabla usa los valores en su moneda original.

En **Facturas**, elige **Mes inicial** y **Mes final** y pulsa **Consultar**. Se incluyen ambos meses según el periodo contable. Para consultar un solo mes, selecciónalo en los dos campos. El reporte mensual abre en el mes final y puedes elegir otro mes desde el reporte.

La captura de facturas ofrece **FREIGHT, BROKER, STORAGE y OTROS**. OTROS usa el concepto `OTHER` del consolidado; la importación acepta ambas etiquetas. El buscador de referencias se abre al entrar al campo, filtra por la empresa de la factura y permite seleccionar con flechas y Enter. Cada línea conserva su propia referencia y su concepto. La referencia completa se muestra debajo del campo y puede ocupar varias líneas. Los filtros de finanzas e historial distribuyen los campos sin comprimir sus opciones.

### Reporte mensual

Elige el mes y pulsa **Consultar**. Si hay dos monedas, cambia entre USD y MXN para verlas por separado. Cada tarjeta abre su propio detalle.

- **Saldo de provisiones** muestra el saldo inicial más las altas y ajustes, menos el importe aplicado en el mes. Las provisiones liquidadas siguen visibles en la tabla con saldo cero.
- **Aplicado en el mes** suma lo descontado de provisiones en su moneda, incluidas las reversiones con signo negativo. El detalle muestra también los importes de la factura y el tipo de cambio cuando corresponde.
- **Facturas por aplicar** acumula los importes pendientes hasta el mes consultado en la moneda de cada factura. El contador considera una sola vez cada factura aunque aparezca en varias referencias. La aplicación a una provisión y el pago al proveedor son procesos distintos.

Selecciona un proveedor o un concepto para filtrar el detalle y ver su subtotal. El desglose por concepto muestra el saldo, el importe aplicado o el pendiente, según la tarjeta activa. Los importes de las tarjetas corresponden al corte completo. El CSV incluye todos los proveedores y monedas de la consulta.

Métricas y Reporte mensual agrupan **DICEX S.A DE C.V.** y **DICEX LOGISTICA S.A. DE C.V.** bajo **DICEX**. El detalle y el CSV conservan la razón social de origen. La agrupación solo afecta al análisis y mantiene las reglas de conciliación por proveedor.

### Flujo financiero

1. En **Provisiones**, pulsa **Nueva provisión**, selecciona una referencia, proveedor, concepto **FREIGHT**, **BROKER** o **STORAGE**, fecha, moneda e importe. **Guardar provisión** la aprueba automáticamente y la incorpora al saldo. Los cargos extra y la línea de costo están en **Más datos**. Los borradores completos anteriores se activan al consultar la tabla con acceso de Finanzas o Administración.
2. En **Facturas**, usa **Cargar Excel** para elegir el consolidado, revisar las filas y guardar las facturas listas. El importe se aplica a sus provisiones automáticamente. **Agregar factura** permite la captura manual.
3. La tabla muestra importe, aplicado y pendiente. **Detalle** abre las referencias, los impuestos y las acciones especiales de la factura. **Reporte mensual** abre el análisis del mes seleccionado.
4. Los meses nuevos se preparan automáticamente al guardar la primera provisión o factura. Los meses cerrados conservan su cierre. **Historial** muestra quién registró, aprobó, modificó o canceló cada movimiento.

| Provisión | Neto facturado | Resultado |
| --- | --- | --- |
| 500 | 500 | Liquidada; saldo 0 |
| 500 | 300 | Parcial; saldo 200 arrastrado |
| 500 | Sin factura | Viva; saldo 500 arrastrado |
| 500 | 600 | Liquidada; 100 de factura pendientes/sin provisión |

**Reglas:** la captura manual concilia el neto; la importación XLSX concilia **USD AMOUNT completo**, ya convertido en el archivo. Ambos flujos aplican el importe contra provisiones aprobadas de la misma referencia, empresa, proveedor y concepto. Primero se consumen las de la misma moneda; después, las de otra moneda con el tipo de cambio capturado. Dentro de cada grupo se respeta el mes de origen más antiguo. Las referencias y sus alias deben existir en el master. Los impuestos manuales se guardan por separado; la importación conserva la moneda y los impuestos originales como evidencia.

Al guardar o aprobar una provisión, la API aplica su saldo a las facturas compatibles que ya estaban pendientes. Empieza por la fecha de emisión más antigua. Si coincide, usa el momento de registro y luego el folio. La liberación se contabiliza en el mes más reciente entre el origen de la provisión, el registro de la factura y sus últimos movimientos. Ese mes debe estar abierto. Si el saldo se agota durante una aplicación, el resto de la factura queda pendiente.

En **Facturas → Aplicar pendientes en lote**, selecciona el rango de registro, el mes de aplicación y, si quieres acotar la consulta, el proveedor o la referencia exacta. La vista previa muestra los importes por moneda, las líneas de provisión y el saldo pendiente de cada factura. Las facturas comparten el saldo en el mismo orden que el cruce automático. Si los datos cambian entre la vista previa y la confirmación, genera una vista previa actualizada. En **Detalle** puedes consultar el motivo del pendiente para el mes de registro de la factura.

En **Provisiones → Importar provisiones**, descarga la plantilla `.xlsx` y llena Referencia, Proveedor, Concepto, Fecha de provisión, Moneda e Importe. Usa fechas del mes seleccionado. Cargos extra, Empresa y Línea son opcionales. Indica la empresa si una referencia es ambigua y la línea si agregas otra provisión a una combinación de referencia, proveedor y concepto que ya tiene registros en el mes. La vista previa muestra los errores por fila, los duplicados y los totales por moneda. Tras corregir las filas observadas, confirma el lote para guardar y aprobar todas las provisiones nuevas en una operación. La conciliación con facturas pendientes se ejecuta durante el registro.

El saldo de cada mes se calcula como **saldo inicial + altas + ajustes − liberaciones netas**. Las provisiones mantienen su mes de origen; el arrastre no crea copias ni nuevas provisiones. Los totales de cada moneda permanecen separados. Una provisión liquidada se conserva como `CLOSED`; no se borra ni se marca como cancelación administrativa.

**Cancelar factura** exige mes abierto y motivo, registra reversiones y restituye los saldos afectados. Los movimientos originales se conservan y el reporte de meses anteriores no cambia por una reversión posterior. La conciliación y reversión no pueden retroceder respecto del último mes con movimientos de la referencia. Los importes positivos/negativos del reporte distinguen aplicación y reversión.

Los reportes son consultas calculadas, **no cierres contables bloqueados**. Una captura o aprobación retroactiva en un periodo que sigue abierto puede modificar su reporte. Desde Provisiones, el reporte respeta referencia, responsable y operación consultados, incluyendo todos los estados. Desde Facturas, cubre todas las referencias autorizadas del mes elegido; la búsqueda de folio solo afecta la lista de facturas. El CSV separa filas `SALDO`, `MATCH`, `REVERSAL` y `UNPROVISIONED` para evitar sumar saldos y movimientos como si fueran el mismo dato.

### Provisiones y facturas en monedas distintas

- En **Agregar factura**, abre **Tipo de cambio para provisiones en otra moneda** y captura el cambio y su fecha. El formato siempre es **MXN por 1 USD**; por ejemplo, 20 indica 1 USD = 20 MXN, tanto para una factura en pesos como en dólares. El campo se abre al elegir MXN.
- Para una factura existente, abre **Detalle**, completa el tipo de cambio y su fecha y pulsa **Aplicar a provisiones**. Las facturas pendientes que tienen provisiones en otra moneda muestran **Falta tipo de cambio**. Se puede guardar una factura y completar este dato después.
- Ejemplo ilustrativo: provisión de 680 USD y factura de 5,600 MXN, con cambio capturado de 20 MXN/USD: se aplican 5,600 MXN a la factura, se descuentan 280 USD de la provisión y quedan 400 USD. La conversión funciona también con provisiones en MXN y facturas en USD. Cuando se cubre todo el saldo, la provisión queda **Liquidada**; un excedente de factura permanece pendiente.
- Se conservan los importes y monedas originales. Cada movimiento registra por separado cuánto se aplicó a la factura, cuánto se descontó de la provisión, tipo de cambio, fecha, origen de captura y usuario. El cálculo usa decimales y cuatro decimales de moneda, con redondeo HALF_UP; nunca supera los saldos disponibles. Una diferencia menor al mínimo representable permanece pendiente cuando no permite un movimiento positivo en ambas monedas.
- Si se cambia el tipo de cambio de una factura con saldo pendiente, se usa para las siguientes aplicaciones. Las aplicaciones anteriores conservan el cambio usado. Cancelar la factura devuelve exactamente los importes originales de cada aplicación y sus tasas, incluso cuando hubo varios cambios.
- **Movimientos de referencia**, el detalle de factura, el reporte mensual y su CSV muestran lo aplicado en ambas monedas. Los totales de provisiones se mantienen en la moneda de cada provisión.
- En **Cargar Excel**, **Tipo de cambio para provisiones en pesos** permite usar un cambio y una fecha comunes. Si cada factura usa un cambio distinto, complétalo después en su Detalle. **USD AMOUNT ya está en USD**: se conserva como base conciliable; el cambio sirve para descontar las provisiones en MXN. El archivo original y su evidencia permanecen guardados.

Esta mejora utiliza los campos de moneda y evidencia existentes; se activa al actualizar la aplicación, también para facturas ya registradas. La tasa se captura de manera explícita para cada factura o lote.


### Permisos e historial

- **Finanzas y Super Admin:** consulta financiera de todos los responsables, apertura de periodos, creación y aprobación de provisiones, registro/conciliación/cancelación de facturas.
- **Gerencia:** consulta financiera e historial; sin cambios financieros.
- **Operaciones:** consulta de saldos, reporte e historial de sus propias referencias. Los permisos de edición de Masters se conservan.

El servidor obtiene la identidad del usuario autenticado. Los eventos nuevos guardan su nombre/correo, acción y valores anteriores/nuevos. Incluye altas, cambios de campos, vaciado de valores, documentos agregados, aprobaciones, aplicaciones y cancelaciones. No registra cada pulsación: registra cambios guardados. No se ofrece borrado físico de embarques; su cancelación es un cambio de estado auditado. La auditoría y las asignaciones financieras rechazan UPDATE/DELETE en PostgreSQL. La hora se muestra en Ciudad de México y los filtros de fechas del historial se indican en UTC.

### Actualizar una instalación existente

Esta versión requiere **0011_reference_families**, además de las migraciones anteriores; `0005_invoice_excel` conserva la evidencia original de la importación. No regeneres `.env`.

Con Docker, desde la raíz:

```powershell
git pull --ff-only origin main
docker compose build api migrate web
docker compose run --rm migrate
docker compose up -d api web
```

En producción, actualiza la entrega, verifica las conexiones y aplica las migraciones de SQL Server con `python -m app.runtime migrate --env-file RUTA_A_MIGRATION_ENV` desde `backend`. Después reinicia ambos servicios. Con SQLite local, detén la aplicación, respalda el archivo y actualiza el código; no ejecutes las migraciones PostgreSQL. El esquema local se prepara automáticamente y las versiones 1 a 5 se actualizan hasta la 6 mediante cambios de esquema, alineación de códigos y asignación de SEC faltantes. Se conservan registros y vínculos financieros; las filas que reciben un SEC incrementan su versión para detectar ediciones anteriores a la actualización. Una versión incompatible detiene el inicio y conserva el archivo. Recarga el navegador con Ctrl+F5.

### Verificación de este bloque

- Compilación Angular de producción correcta, **365 pruebas de backend sin integración externa** y **18 casos de navegador de Finanzas** verificados, incluyendo importación, aprobación automática, captura del tipo de cambio y aplicaciones entre monedas distintas. Otros **9 casos con API real y SQLite** comprueban persistencia, los cinco masters, aplicación parcial y total en otra moneda y restitución al cancelar.
- Casos de API/migración probados con datos ficticios sobre PGlite (motor PostgreSQL embebido): liquidación exacta, arrastre, parciales, excedentes, duplicados, reversiones, moneda/concepto/proveedor, varias referencias, permisos de API, auditoría, periodos cerrados y FIFO.
- La batería de integración está preparada para PostgreSQL nativo y el rol restringido de producción en GitHub Actions. **PGlite no sustituye esa validación de permisos de base de datos ni la prueba de concurrencia nativa**. Docker y SSO real requieren validación en el entorno autorizado antes del piloto.


![Historial con datos ficticios](frontend/docs/history-preview.png)

### Importar el consolidado de facturación

1. En **Facturas**, abre **Cargar Excel** y selecciona un `.xlsx` de hasta 10 MB con la hoja `CONSOLIDADO <año>`. La revisión comienza automáticamente.
2. El mes de cada factura se obtiene de `MOUTH` y el año del nombre de la hoja. Una carga puede incluir varios meses; se procesan en orden cronológico. La fecha de la factura se conserva por separado.
3. **Coincidencias** muestra las facturas relacionadas con los masters. **Por revisar** reúne las coincidencias con algún dato pendiente. **Ya registradas** y **Sin referencia** permiten consultar el resto sin saturar la revisión principal. La búsqueda filtra la vista, pero no cambia el conjunto que se consolidará.
4. Si el nombre del proveedor es nuevo, se indica en su fila y se registra automáticamente al consolidar esa factura. La vista previa no crea registros. Los nombres existentes se reutilizan por coincidencia exacta normalizada; un proveedor inactivo o ambiguo requiere una selección explícita. **Ajustar proveedor o empresa**, dentro de la factura, permite elegir un registro existente; el ajuste se vuelve a revisar automáticamente y afecta al mismo nombre en todo el archivo.
5. **Consolidar N facturas** registra todas las listas y aplica sus importes a las provisiones compatibles. Solo se crean proveedores para las facturas confirmadas. Los lotes de hasta 100 facturas son atómicos; si falla un lote, los anteriores permanecen registrados y se reconocen como duplicados al reintentar.
6. **Volver a facturas** conserva el rango si incluye el mes más reciente de la carga. Si queda fuera, abre la consulta en ese mes. **Reporte mensual** permite consultar cada mes: estado de provisiones (vivas, vivas parciales, liquidadas o canceladas), importes aplicados y saldo pendiente. La vista **Facturas aplicadas** incluye referencia, folio, fecha de factura, fecha de aplicación, importes en ambas monedas y estado al cierre. El CSV incluye esas fechas, el mes de aplicación y el saldo histórico; no reemplaza el saldo del mes consultado por el actual.

La búsqueda utiliza el encabezado **REFERENCIA**, aunque esté en G; **NO TOCAR** es auxiliar. Reconoce la referencia actual y sus alias, normalizando espacios y mayúsculas. No crea embarques ni relaciona automáticamente una referencia con otra empresa. Los proveedores de las filas sin referencia registrada no se añaden al catálogo. Las provisiones sin factura conservan su saldo y aparecen en el reporte de meses posteriores.

La identidad de factura usa compañía, proveedor y folio normalizado. El concepto se toma del primer `TYPE` (Freight, Broker, Storage y Other/OTROS); se respeta cada concepto sin sumarlos entre sí. La referencia debe coincidir de manera única con un embarque o alias registrado. Un movimiento `PAQUETERIA` sin referencia concreta necesita corregirse o vincularse antes de importar.

**El importe conciliable es la columna `USD AMOUNT` completa**, redondeada a cuatro decimales según la precisión del sistema. No se recalculan fórmulas ni tipos de cambio. Un resultado de fórmula sin valor guardado requiere abrir, recalcular y guardar el Excel. `TOTAL`, subtotal, impuestos, moneda original, fórmula USD, fila, nombre y huella del archivo quedan guardados como evidencia. La columna interna `net_amount` contiene la base conciliable; `source_data.amount_basis = USD_AMOUNT` distingue las importaciones de la captura manual neta. El reporte CSV incluye esta base.

Si una celda de **REFERENCIA** contiene varias referencias separadas por `//`, el sistema reparte equitativamente el `USD AMOUNT` de esa fila entre ellas, con ajustes de redondeo al cuarto decimal para conservar el total exacto. La vista previa muestra el importe de cada partida y conserva una sola factura por compañía, proveedor y folio. Se conserva la celda original y el reparto como evidencia; cada partida se aplica a sus propias provisiones. Una referencia puede recibir cargos de varias facturas distintas. Las referencias repetidas dentro de una lista (incluidos alias del mismo embarque), listas incompletas, referencias sin coincidencia única o repartos que no admiten un importe positivo en cada partida requieren revisión de toda la factura. Las barras simples `/` no se interpretan como separadores de referencias.

Una factura con varias referencias en filas distintas e importe concentrado en una fila, otra en cero, no se reparte automáticamente: se bloquea el grupo completo hasta corregir el reparto en el Excel. También requieren revisión las notas de crédito, negativos, fechas inválidas, conceptos desconocidos o fechas/meses inconsistentes dentro de la factura. Si dos nombres de proveedor o compañía terminan identificando la misma factura al aplicar equivalencias, se bloquea su importación hasta unificar los datos, incluso si uno de los grupos tiene errores o pertenece a otro mes. No se sustituyen referencias por coincidencia aproximada.

Desde el master, selecciona una celda y pulsa **Movimientos**. Desde Provisiones o el detalle de una factura, pulsa la referencia. La consulta reúne provisiones, facturas y auditoría, respeta el alcance del usuario y permite cargar el historial completo por páginas. **Ampliar master** oculta controles secundarios temporalmente sin perder las filas ni los cambios pendientes.

Validación de la actualización XLSX: 177 pruebas de backend sin base externa y 30 casos de parser/finanzas sobre PGlite aprobados. La lectura se comprobó también contra el consolidado suministrado, sin incorporar datos operativos al repositorio. Las pruebas de navegador usan respuestas de API y datos ficticios; la integración con PostgreSQL nativo y Microsoft Entra ID sigue pendiente en el entorno autorizado.


La migración `0006_provision_date` agrega la fecha exacta en PostgreSQL. La base SQLite local se actualiza automáticamente desde las versiones 1 a 5 hasta la 6, conservando filas, identificadores y vínculos financieros. La versión 3 permite las operaciones y estados manuales y los nombres libres de transportista y naviera. Las provisiones históricas sin día conocido conservan su mes y muestran «Día no registrado»; no se les atribuye una fecha inventada.

![Captura de provisión con fecha exacta y concepto](frontend/docs/provision-date-preview.png)

### Vistas del centro de referencias

Capturas de la aplicación implementada con datos de prueba.

![Centro de referencias](frontend/docs/centro-referencias.png)

![Familia de referencias](frontend/docs/familia-referencias.png)

### Control de referencias en los masters

En **Inicio → Mis masters**, cada responsable muestra el número de filas guardadas con avisos. Abre el contador para consultar la referencia, su SEC o fila de Excel cuando esté disponible y el motivo: rojo para duplicadas, ámbar para formato y verde cuando no hay avisos. Si una fila tiene ambos problemas, cuenta una sola vez en el total y aparece en ambos filtros. Se pueden buscar y paginar los avisos desde esa ventana. Los duplicados entre masters se detectan de acuerdo con los permisos de consulta del usuario. Los contadores se actualizan al regresar a Inicio o al cerrar la actualización de Excel; si falla la consulta no se muestra un cero falso.

Los avisos se muestran exclusivamente en Inicio; la hoja de operaciones y la hoja de Excel se mantienen sin indicadores ni filtros de avisos. El detector analiza las referencias guardadas conforme a la nomenclatura JE versión 01 del 08/10/2026, incluyendo las referencias repetidas sin clave normalizada. Los distintivos válidos (.1, .2, .DMR, .PFA y .CS seguido de números) se conservan como referencias distintas. Las referencias históricas y las BU no contempladas en la nomenclatura vigente se señalan para revisar, sin bloquear la carga ni alterar Excel o los datos financieros. Guarda cualquier corrección antes de volver a Inicio para actualizar los contadores.

Al elegir **Actualizar todos desde Excel** se puede pulsar **Cancelar actualización**. Si está leyendo un archivo, se cancela la solicitud de vista previa y ya no se confirma ese master; la lectura del servidor puede finalizar en segundo plano. Si ya está confirmando la actualización, se permite que esa transacción termine y no se inicia el siguiente master. Las actualizaciones completadas se conservan y los masters cancelados pueden reintentarse.
