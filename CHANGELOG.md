# Changelog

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
