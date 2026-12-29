# Changelog

## 2026-12-29 — Actualizar el saldo de un conteo

- El Registro de Conteos señala los productos contados cuyo saldo de NOW cambió, aunque sea por pocos gramos, y permite verlos juntos.
- Al abrir uno se compara el saldo del conteo con el último de NOW y se puede actualizar sin pesar otra vez. También desde el detalle en Conteo Cíclico.
- Se actualizan todas las partes del producto y sale de "Recontar". Solo supervisor o administrador; queda en la auditoría.
- Solo en inventarios abiertos: el ciclo activo o, en almacenes sin ciclo, los últimos 7 días.

## 2026-12-29 — Registro de Conteos: lo último arriba

- El registro abre con lo último que se contó arriba, con día y hora. Todas las columnas se ordenan y filtran.
- Selector Contados / Pendientes cuando hay un ciclo abierto. Los pendientes se cuentan desde ahí.
- Columna Categoría en el registro. Los resúmenes pasan a una sola franja; se quitan "Total registros" y "Con cajas".
- Conteo Cíclico muestra el último producto contado y ordena los contados por hora.
- Aviso cuando el saldo de NOW cambia después del conteo sin que haya consumo.

## 2026-12-29 — Excel del ciclo con el saldo actual

- En el ciclo abierto, "Saldo Inicial" se reemplaza por "Saldo NOW": el último saldo cargado, igual que en pantalla. "Últ. Consumo" también sale del último saldo.
- Se agregan "Fecha de Conteo" y "Fecha del Saldo". La diferencia no cambia: compara con el saldo del momento del conteo.
- El tablero indica de qué fecha son los saldos.

## 2026-12-29 — Conteo Cíclico: colorantes y auxiliares

- Selector Todo / Colorantes / Auxiliares con lo contado de cada grupo. Acota el avance, las tarjetas, la lista y la hoja PDF.
- Columna "Categoría" con orden y filtro, también en el Excel del ciclo y en el combinado.
- Son colorantes los códigos 0200 a 0299, salvo que el Maestro de Productos diga "Colorante" o "Auxiliar", que ahora se pueden elegir ahí.

## 2026-12-28 — Conteo Cíclico: ordenar y filtrar por columna

- Cada columna se ordena con un clic en su título: ascendente, descendente y de vuelta al orden sugerido.
- El embudo de cada columna filtra como en Excel: lista de valores para marcar con buscador, o desde/hasta en las cantidades.
- Código, ubicación, estado y fecha del conteo pasan a ser columnas propias. Los títulos quedan fijos al bajar.
- Cada tarjeta de estado recuerda su orden y sus filtros. La hoja PDF sale con lo que se ve y en ese orden.
- Los filtros de columna reemplazan a los selectores "Antigüedad" y "Ordenar por", y al agrupado por ubicación.

## 2026-12-28 — Tablero de Conteo Cíclico más claro

- Un solo avance con barra por estado; las tarjetas de estado filtran la lista. Reemplazan a las dos barras de progreso y a las columnas.
- Lista compacta con saldo, físico y diferencia en columnas. La diferencia se muestra contra el saldo del momento del conteo.
- Las recomendaciones pasan a ser el orden sugerido de "Por contar", con filtro de antigüedad y hoja PDF. Se puede agrupar por ubicación.
- "Registrar conteo" abre el formulario directo. Recalcular, Cerrar ciclo y Reiniciar Q1 están en el menú de opciones.
- La vista elegida se conserva al ir a contar y volver.
- Si el Excel previo al cierre falla, el ciclo ya no se cierra.

## 2026-12-28 — Registro de inventario más rápido

- Toda caja sale "Sin tara". La de colorantes (1.8 kg) ya no se aplica sola: se ofrece con un botón. Las cajas siguientes repiten la tara de la anterior.
- Buscador de ubicaciones que marca las que ya tienen conteo en el ciclo, y propone la última usada y la que sigue. Encuentra "c01n1" aunque se escriba sin guion.
- El buscador de productos muestra primero los que faltan y cuánto se contó de los demás.
- "Guardar y contar otro" conserva la ubicación y deja lista la búsqueda del siguiente producto.
- "Varias iguales" agrega de una vez cajas del mismo peso. Enter pasa a la caja siguiente.
- El total y los botones de guardar quedan siempre a la vista. Salir con pesos sin guardar pide confirmación.
- Nuevo `GET /inventory/count-context` con el avance por ubicación y producto.

## 2026-12-28 — Integridad de la toma de inventario

- Un producto pesado por partes se suma dentro de su ciclo (o de la misma fecha, si no hay ciclo). "Recontar desde cero" reemplaza lo anterior sin borrarlo. La regla vive en `lib/inventory-count.ts` y la usan tablero, estadísticas, reportes y panel diario.
- No se guarda un conteo sin peso; el cero exige marcar "Sin stock".
- Los reintentos por corte de red ya no duplican (`client_request_id`).
- La diferencia se calcula con el saldo del servidor. Solo supervisores pueden corregirlo y la auditoría guarda antes y después.
- Importar Excel: usa el saldo real, reemplaza lo contado de los productos del archivo y rechaza cantidades ambiguas como "1,470".
- Ciclo: botones Cerrar ciclo, Recalcular y Marcar verificado. Un ciclo cerrado no admite cambios ni recibe conteos antiguos.
- Formulario: hasta 50 cajas, borrador que conserva la tara, aviso de saldo desactualizado y de fotos no guardadas.
- Fechas en hora de Perú. Corregidos los errores 500 de Cuadre y Rondas.
- Migración 0030: registra columnas que faltaban en el journal y vincula al ciclo activo sus conteos.
- Pruebas de integración contra PostgreSQL embebido (`inventory-flow.test.ts`).

## 2026-05-22

### Auditoría completa — Fases 0 a 3 (commit `55cccfa`)

#### Seguridad
- 🔒 `env.example`: Credenciales reales reemplazadas por placeholders
- 🔒 `email-recipients.ts`: 21 emails corporativos eliminados del código,
  movidos a variables de entorno (`NOTIFY_*`, `SMTP_EMAIL`)
- 🔒 `compatibility.ts`: Gemini API key movida de query param a header
- 🔒 `rate-limit.ts`: Todos los rate limiters condicionados a producción
- 🔒 `app.ts`: CSP configurado via Helmet

#### Calidad de código
- ♻️ `email.ts`, `notifications.ts`: `console.warn`/`console.error` → `logger`
- ♻️ `seed.ts`: Seed protegido contra ejecución en producción
- ♻️ `tsconfig.base.json`: `strictFunctionTypes` y `noImplicitOverride` activados
- 🐛 15 errores TypeScript pre-existentes corregidos (`auth.ts`, `seed.ts`, `admin-users.ts`, etc.)

#### Rendimiento
- ⚡ `inventory.ts`: Endpoint `/stats` optimizado — 1 SQL con CTE vs N iteraciones en JS
- ⚡ `compatibility.ts`: Cache en memoria para Gemini (TTL 24h)
- ⚡ `inventory.ts`: Queries de listado paralelizadas con `Promise.all`

#### Infraestructura
- 🗑️ 74 archivos de legado Replit eliminados (mockup-sandbox, plugins, doc)
- 📦 `xlsx` unificado en catálogo pnpm

### Correcciones post-auditoría (commit `55cccfa`)

- ✨ `compression` middleware agregado a Express (gzip/brotli)
- ♻️ Catch blocks vacíos → `logger.warn` en `inventory.ts`, `audit.ts`
- ♻️ Casts `as any` reemplazados por tipado explícito en `msds.ts`, `compatibility.ts`
- ♻️ Helper `excel-parser.ts` creado; refactorizadas 4 rutas (`products.ts`, `balances.ts`,
  `lot-evaluations.ts`, `epp.ts`) — eliminado código duplicado de parseo Excel
- 📝 `env.example`: Agregadas `GOOGLE_DRIVE_PHOTOS_FOLDER_ID`, `GOOGLE_DRIVE_MSDS_FOLDER_ID`
- 🔧 Script `pnpm run format` agregado (prettier)
