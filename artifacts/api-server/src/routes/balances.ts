import { Router } from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import { db } from "@workspace/db";
import { balanceRecordsTable, inventoryRoundsTable } from "@workspace/db";
import { eq, desc, and, isNull, sql } from "drizzle-orm";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../lib/auth.js";
import { z } from "zod/v4";
import { asyncHandler } from "../lib/async-handler.js";
import { destructiveActionLimiter } from "../lib/rate-limit.js";
import { generateId } from "../lib/id.js";
import { todayPeru } from "../lib/date.js";
import { parseExcelBuffer } from "../lib/excel-parser.js";

/**
 * Balances / Saldos
 * GET /balances, POST /balances, GET /balances/:id, PUT /balances/:id, DELETE /balances/:id
 */

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const TEMPLATE_HEADERS = ["almacen", "tipo", "codigo", "descripcion_producto", "um", "cantidad", "ubicacion", "zona", "ultimo_consumo"];

const balanceSchema = z.object({
  warehouse: z.string().min(1),
  type: z.string().optional(),
  code: z.string().min(1),
  productDescription: z.string().min(1),
  unit: z.string().min(1),
  quantity: z.coerce.number().finite().default(0),
  balanceDate: z.string().min(1),
  notes: z.string().optional(),
});

/** Parse a date value from Excel import into YYYY-MM-DD.
 *  Handles: JS Date objects, "DD/MM/YYYY", "YYYY-MM-DD", Excel serials, empty → "2013-01-01". */
function parseImportDate(val: unknown): string {
  if (val === null || val === undefined || val === "") return "2013-01-01";

  if (val instanceof Date) {
    if (isNaN(val.getTime())) return "2013-01-01";
    return val.toISOString().slice(0, 10);
  }

  const s = String(val).trim();
  if (!s) return "2013-01-01";

  // ISO format already: YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY (Spanish Excel)
  const dmy = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
  if (dmy) {
    const d = dmy[1]!.padStart(2, "0");
    const m = dmy[2]!.padStart(2, "0");
    const y = dmy[3]!;
    return `${y}-${m}-${d}`;
  }

  // Excel serial number (days since 1899-12-30)
  const num = parseFloat(s);
  if (!isNaN(num) && num > 40000 && num < 70000) {
    const date = new Date((num - 25569) * 86400 * 1000);
    return date.toISOString().slice(0, 10);
  }

  // Try generic JS date parse
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);

  return "2013-01-01";
}

router.get("/template", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;

  // Build the template from the latest complete snapshot per warehouse.
  // Keep product type and each physical location distinct.
  const latestRows = await db.execute(sql`
    WITH latest_snapshot AS (
      SELECT DISTINCT ON (warehouse)
        warehouse, balance_date, batch_id
      FROM balance_records
      ${warehouse && warehouse !== "all" ? sql`WHERE warehouse = ${warehouse}` : sql``}
      ORDER BY warehouse, balance_date DESC, created_at DESC, id DESC
    )
    SELECT DISTINCT ON (
      br.warehouse, br.type, br.code, br.unit,
      COALESCE(br.location_summary, ''), COALESCE(br.zone_summary, '')
    )
      br.warehouse, br.type, br.code, br.product_description, br.unit, br.quantity,
      br.ultimo_consumo, br.location_summary, br.zone_summary
    FROM balance_records br
    JOIN latest_snapshot s
      ON s.warehouse = br.warehouse
     AND s.balance_date = br.balance_date
     AND s.batch_id IS NOT DISTINCT FROM br.batch_id
    WHERE TRUE
      ${warehouse && warehouse !== "all" ? sql`AND br.warehouse = ${warehouse}` : sql``}
    ORDER BY br.warehouse, br.type, br.code, br.unit,
      COALESCE(br.location_summary, ''), COALESCE(br.zone_summary, ''),
      br.balance_date DESC, br.created_at DESC, br.id DESC
  `);

  const wb = XLSX.utils.book_new();
  const rows = (latestRows.rows as {
    warehouse: string; type: string | null; code: string;
    product_description: string; unit: string; quantity: string;
    ultimo_consumo: string | null; location_summary: string | null; zone_summary: string | null;
  }[]).map(r => ({
    almacen: r.warehouse,
    tipo: r.type ?? "",
    codigo: r.code,
    descripcion_producto: r.product_description,
    um: r.unit,
    cantidad: r.quantity,
    ubicacion: r.location_summary ?? "",
    zona: r.zone_summary ?? "",
    ultimo_consumo: r.ultimo_consumo ?? "",
  }));

  if (rows.length === 0) {
    rows.push({ almacen: "QA", tipo: "Q", codigo: "PROD-001", descripcion_producto: "Ácido Sulfúrico 98%", um: "L", cantidad: "100", ubicacion: "", zona: "", ultimo_consumo: "" });
  }

  const ws = XLSX.utils.json_to_sheet(rows, { header: TEMPLATE_HEADERS });
  ws["!cols"] = TEMPLATE_HEADERS.map(h => ({ wch: Math.max(h.length + 6, 22) }));
  XLSX.utils.book_append_sheet(wb, ws, "Saldo Actualizado");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="plantilla_saldo.xlsx"');
  res.send(buf);
}));

router.post(
  "/import",
  requireAuth,
  requireRole("supervisor", "admin", "operator"),
  upload.single("file"),
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    if (!req.file) { res.status(400).json({ error: "No se recibió ningún archivo" }); return; }
    let rawRows: Record<string, unknown>[];
    try {
      rawRows = parseExcelBuffer(req.file.buffer, { cellDates: true }).rawRows;
    } catch (e) {
      res.status(400).json({ error: (e as Error).message }); return;
    }

    const normalizedRows = rawRows.map(row => {
      const n: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row)) n[k.toLowerCase().trim().replace(/\s+/g, "_")] = v;
      return n;
    });

    const todayDate = todayPeru();
    const batchId = generateId();
    const userId = req.userId;
    let inserted = 0;
    let updated = 0;
    const errors: Array<{ row: number; code: string; error: string }> = [];

    for (let i = 0; i < normalizedRows.length; i++) {
      const row = normalizedRows[i]; const rowNum = i + 2;
      try {
        const code = String(row.codigo ?? "").trim();
        const productDescription = String(row.descripcion_producto ?? "").trim();
        const unit = String(row.um ?? "").trim();
        const warehouse = String(row.almacen ?? "General").trim();
        const balanceDate = String(row.fecha ?? row.fecha_de_hoy ?? "").trim() || todayDate;
        const quantityText = String(row.cantidad ?? "0").trim() || "0";
        const quantity = Number(quantityText);
        const type = String(row.tipo ?? "").trim() || undefined;
        const locationSummary = String(row.ubicacion ?? "").trim();
        const zoneSummary = String(row.zona ?? "").trim();

        // Parse and store ultimo_consumo from ERP — default to 2013-01-01 if empty
        const ultimoConsumo = parseImportDate(row.ultimo_consumo);

        if (!code) { errors.push({ row: rowNum, code: "(vacío)", error: "El campo 'codigo' es obligatorio" }); continue; }
        if (!productDescription) { errors.push({ row: rowNum, code, error: "El campo 'descripcion_producto' es obligatorio" }); continue; }
        if (!unit) { errors.push({ row: rowNum, code, error: "El campo 'um' es obligatorio" }); continue; }
        if (!Number.isFinite(quantity)) { errors.push({ row: rowNum, code, error: "El campo 'cantidad' debe ser numérico" }); continue; }

        const existing = await db.select({ id: balanceRecordsTable.id })
          .from(balanceRecordsTable)
          .where(and(
            eq(balanceRecordsTable.warehouse, warehouse),
            eq(balanceRecordsTable.code, code),
            type ? eq(balanceRecordsTable.type, type) : isNull(balanceRecordsTable.type),
            eq(balanceRecordsTable.balanceDate, balanceDate),
            eq(balanceRecordsTable.unit, unit),
            locationSummary ? eq(balanceRecordsTable.locationSummary, locationSummary) : isNull(balanceRecordsTable.locationSummary),
            zoneSummary ? eq(balanceRecordsTable.zoneSummary, zoneSummary) : isNull(balanceRecordsTable.zoneSummary),
            eq(balanceRecordsTable.source, "EXCEL")
          ))
          .limit(1);

        if (existing.length > 0) {
          await db.update(balanceRecordsTable)
            .set({ productDescription, unit, quantity, type, ultimoConsumo, batchId, source: "EXCEL", sourceRunId: null, locationSummary: locationSummary || null, zoneSummary: zoneSummary || null, registeredBy: userId, updatedAt: new Date() })
            .where(eq(balanceRecordsTable.id, existing[0]!.id));
          updated++;
        } else {
          const id = generateId();
          await db.insert(balanceRecordsTable).values({
            id, warehouse, type, code, productDescription, unit, quantity,
            balanceDate, ultimoConsumo, batchId, source: "EXCEL", locationSummary: locationSummary || null,
            zoneSummary: zoneSummary || null, registeredBy: userId,
          });
          inserted++;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Error desconocido";
        const code = String(row.codigo ?? "").trim() || `fila ${rowNum}`;
        errors.push({ row: rowNum, code, error: msg });
      }
    }
    // Cerrar ronda anterior y crear nueva al importar saldos
    try {
      const warehouses = [...new Set(normalizedRows.map(r => String(r.almacen ?? "General").trim()))];
      for (const w of warehouses) {
        // Cerrar ronda activa anterior
        const [activeRound] = await db.select({ id: inventoryRoundsTable.id })
          .from(inventoryRoundsTable)
          .where(and(eq(inventoryRoundsTable.warehouse, w), eq(inventoryRoundsTable.status, "active")))
          .limit(1);
        if (activeRound) {
          // Calcular totales
              const statsResult = await db.execute(sql`
            SELECT
              COALESCE(SUM(ir.physical_count), 0) AS total_physical,
              COUNT(ir.id)::int AS record_count
            FROM inventory_records ir
            WHERE ir.round_id = ${activeRound.id} AND ir.superseded_at IS NULL
          `);
              const row = statsResult.rows[0] || {};
          await db.update(inventoryRoundsTable)
            .set({
              status: "closed",
              closedAt: new Date(),
              closedBy: req.userId,
              totalPhysical: Number(row.total_physical) || 0,
              recordCount: Number(row.record_count) || 0,
            })
            .where(eq(inventoryRoundsTable.id, activeRound.id));
        }
        // Obtener siguiente número de ronda
        const [lastRound] = await db.select({ maxNum: sql`COALESCE(MAX(round_number), 0)` })
          .from(inventoryRoundsTable)
          .where(eq(inventoryRoundsTable.warehouse, w));
        const nextNum = Number(lastRound?.maxNum ?? 0) + 1;
        // Crear nueva ronda
        await db.insert(inventoryRoundsTable).values({
          id: generateId(),
          warehouse: w,
          roundNumber: nextNum,
          balanceDate: todayPeru(),
          status: "active",
          startedAt: new Date(),
        });
      }
    } catch (err) {
      console.error("Error al crear ronda:", err);
    }
    res.json({ inserted, updated, errors, total: normalizedRows.length, batchId });
  })
);

router.get("/latest", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;

  const rows = await db.execute(sql`
    WITH latest_snapshot AS (
      SELECT DISTINCT ON (warehouse)
        warehouse, balance_date, batch_id
      FROM balance_records
      ${warehouse && warehouse !== "all" ? sql`WHERE warehouse = ${warehouse}` : sql``}
      ORDER BY warehouse, balance_date DESC, created_at DESC, id DESC
    )
    SELECT DISTINCT ON (
      br.warehouse, br.type, br.code, br.unit,
      COALESCE(br.location_summary, ''), COALESCE(br.zone_summary, '')
    )
      br.id, br.warehouse, br.type, br.code, br.product_description, br.unit, br.quantity,
      br.balance_date, br.batch_id, br.notes, br.registered_by, br.created_at, br.updated_at,
      br.ultimo_consumo AS "ultimoConsumo", br.source, br.location_summary AS "locationSummary", br.zone_summary AS "zoneSummary"
    FROM balance_records br
    JOIN latest_snapshot s
      ON s.warehouse = br.warehouse
     AND s.balance_date = br.balance_date
     AND s.batch_id IS NOT DISTINCT FROM br.batch_id
    WHERE TRUE
      ${warehouse && warehouse !== "all" ? sql`AND br.warehouse = ${warehouse}` : sql``}
    ORDER BY br.warehouse, br.type, br.code, br.unit,
      COALESCE(br.location_summary, ''), COALESCE(br.zone_summary, ''),
      br.balance_date DESC, br.created_at DESC, br.id DESC
  `);
  res.json(rows.rows);
}));

router.get("/dates", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  let query = db.selectDistinct({ balanceDate: balanceRecordsTable.balanceDate, batchId: balanceRecordsTable.batchId, warehouse: balanceRecordsTable.warehouse })
    .from(balanceRecordsTable).$dynamic();
  if (warehouse && warehouse !== "all") {
    query = query.where(eq(balanceRecordsTable.warehouse, warehouse));
  }
  const dates = await query.orderBy(desc(balanceRecordsTable.balanceDate));
  res.json(dates);
}));

router.get("/", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const balanceDate = req.query.date as string | undefined;
  const batchId = req.query.batchId as string | undefined;

  const conditions = [];
  if (warehouse && warehouse !== "all") conditions.push(eq(balanceRecordsTable.warehouse, warehouse));
  if (balanceDate) conditions.push(eq(balanceRecordsTable.balanceDate, balanceDate));
  if (batchId) conditions.push(eq(balanceRecordsTable.batchId, batchId));

  let query = db.select().from(balanceRecordsTable).$dynamic();
  if (conditions.length > 0) query = query.where(and(...conditions));
  const records = await query.orderBy(desc(balanceRecordsTable.balanceDate), balanceRecordsTable.code);

  // ultimoConsumo is now a stored field on balance_records — return directly
  res.json(records);
}));

router.get("/:id", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const records = await db.select().from(balanceRecordsTable).where(eq(balanceRecordsTable.id, id as string)).limit(1);
  if (records.length === 0) { res.status(404).json({ error: "Registro no encontrado" }); return; }
  res.json(records[0]);
}));

router.post("/", requireAuth, requireRole("supervisor", "admin", "operator"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const parsed = balanceSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" }); return; }
  const id = generateId();
  const [created] = await db.insert(balanceRecordsTable).values({
    id,
    ...parsed.data,
    registeredBy: req.userId,
  }).returning();
  res.status(201).json(created);
}));

router.put("/:id", requireAuth, requireRole("supervisor", "admin", "operator"), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const parsed = balanceSchema.partial().safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" }); return; }
  const [updated] = await db.update(balanceRecordsTable)
    .set({ ...parsed.data, quantity: parsed.data.quantity ? Number(parsed.data.quantity) : undefined, updatedAt: new Date() })
    .where(eq(balanceRecordsTable.id, id as string)).returning();
  if (!updated) { res.status(404).json({ error: "Registro no encontrado" }); return; }
  res.json(updated);
}));

router.delete("/all", destructiveActionLimiter, requireAuth, requireRole("admin"), asyncHandler(async (_req, res) => {
  await db.delete(balanceRecordsTable);
  res.json({ message: "Todos los saldos eliminados correctamente" });
}));

router.delete("/:id", requireAuth, requireRole("supervisor", "admin"), asyncHandler(async (req, res) => {
  const { id } = req.params;
  const [deleted] = await db.delete(balanceRecordsTable).where(eq(balanceRecordsTable.id, id as string)).returning();
  if (!deleted) { res.status(404).json({ error: "Registro no encontrado" }); return; }
  res.json({ message: "Registro eliminado" });
}));

export default router;
