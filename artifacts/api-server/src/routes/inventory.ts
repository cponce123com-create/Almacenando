import { Router } from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import { parseExcelBuffer, normalizeHeaders } from "../lib/excel-parser.js";
import { db } from "@workspace/db";
import { inventoryRecordsTable, productsTable, inventoryBoxesTable, inventoryCyclesTable, inventoryCycleProductsTable, locationsTable, usersTable } from "@workspace/db";
import { eq, desc, asc, sql, and, inArray, count, max, isNull, isNotNull } from "drizzle-orm";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../lib/auth.js";
import { generateId } from "../lib/id.js";
import { z } from "zod/v4";
import { asyncHandler } from "../lib/async-handler.js";
import { uploadFileToDrive } from "../lib/google-drive.js";
import { writeAuditLog } from "../lib/audit.js";
import { parsePagination } from "../lib/pagination.js";
import { logger } from "../lib/logger.js";
import { validateMimeType } from "../lib/validate-mime.js";
import { isIsoDate, todayPeru } from "../lib/date.js";
import {
  balanceChangeOf, balanceKey, currentCountsSql, groupCounts, isOpenCount, loadLatestBalances, lockActiveCycle, lockCycle, parseQuantity,
  recalcCycleProduct, refreshCycleCounters, round3, supersedeCounts, type CountGroup, type Executor,
} from "../lib/inventory-count.js";

/**
 * Inventario
 * GET /inventory, POST /inventory, PUT /inventory/:id, DELETE /inventory/:id
 * POST /inventory/:id/refresh-balance
 * GET /inventory/product-count, GET /inventory/template, POST /inventory/import
 *
 * Las reglas de cálculo (partes, reconteos, diferencias) están en lib/inventory-count.ts
 */

const router = Router();

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Solo se permiten imágenes"));
  },
});

const boxUpload = upload.fields([
  { name: "photo", maxCount: 1 },
  { name: "photo0", maxCount: 1 },
  { name: "photo1", maxCount: 1 },
  { name: "photo2", maxCount: 1 },
  { name: "photo3", maxCount: 1 },
  { name: "photo4", maxCount: 1 },
]);

const recordDateSchema = z.string().refine(isIsoDate, "La fecha del conteo no es válida.");
const flag = z.preprocess(v => v === "true" || v === true, z.boolean());

const inventorySchema = z.object({
  warehouse: z.string().min(1).default("General"),
  productId: z.string().min(1),
  recordDate: recordDateSchema,
  responsible: z.string().optional(),
  previousBalance: z.string().optional(),
  physicalCount: z.preprocess(v => (v === "" || v == null) ? null : v, z.string().nullable().optional()),
  // "Sin stock": único modo de registrar un conteo de cero sin pesar cajas.
  confirmZero: flag.optional().default(false),
  // add = sumar a lo ya contado · replace = recontar desde cero
  countMode: z.enum(["add", "replace"]).optional(),
  clientRequestId: z.string().min(8).max(80).optional(),
  location: z.string().optional(),
  locationId: z.preprocess(value => value === "" || value == null ? null : value, z.string().nullable().optional()),
  missingLabel: flag.optional().default(false),
  notes: z.string().optional(),
  boxesData: z.string().optional(),
});

// Sin valores por defecto: lo que no se envía no se toca.
const inventoryUpdateSchema = z.object({
  warehouse: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  recordDate: recordDateSchema.optional(),
  responsible: z.string().optional(),
  previousBalance: z.string().optional(),
  physicalCount: z.preprocess(v => (v === "" || v == null) ? undefined : v, z.string().optional()),
  location: z.string().optional(),
  locationId: z.preprocess(value => value === "" ? null : value, z.string().nullable().optional()),
  missingLabel: z.preprocess(v => v === undefined ? undefined : v === "true" || v === true, z.boolean().optional()),
  notes: z.string().optional(),
  boxesData: z.string().optional(),
});

const boxesSchema = z.array(z.object({
  weight: z.string().trim().nullish().transform(v => v ?? ""),
  tare: z.string().trim().nullish().transform(v => v ?? ""),
  lot: z.string().trim().max(120).nullish().transform(v => v ?? ""),
  removePhoto: z.boolean().optional().default(false),
  sourceBoxNumber: z.number().int().positive().optional(),
})).max(50);

type BoxInput = z.infer<typeof boxesSchema>[number];

/** Valida las cajas recibidas y calcula el peso neto. Lanza un Error con un mensaje para el usuario. */
function parseBoxes(raw: string): { boxes: BoxInput[]; netWeight: number | null } {
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error("Los datos de cajas no tienen un formato válido."); }
  const parsed = boxesSchema.safeParse(json);
  if (!parsed.success) throw new Error("Revisa los pesos, taras y lotes de las cajas.");
  let netWeight: number | null = null;
  const boxes = parsed.data.map((box, index) => {
    const weight = box.weight === "" ? 0 : parseQuantity(box.weight);
    const tare = box.tare === "" ? 0 : parseQuantity(box.tare);
    if (weight === null || tare === null || weight < 0 || tare < 0) {
      throw new Error(`Caja ${index + 1}: el peso o la tara no es un número válido.`);
    }
    if (weight > 0 && tare > weight) throw new Error(`Caja ${index + 1}: la tara no puede ser mayor que el peso bruto.`);
    if (weight > 0) netWeight = (netWeight ?? 0) + weight - tare;
    return { ...box, weight: box.weight === "" ? "" : String(weight), tare: box.tare === "" ? "" : String(tare) };
  });
  return { boxes, netWeight: netWeight === null ? null : round3(netWeight) };
}

class CountError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
};

type InventoryRow = typeof inventoryRecordsTable.$inferSelect;

/** Total vigente de cada registro, contando todas las partes de los productos indicados. */
async function loadCountGroups(executor: Executor, productIds: string[]): Promise<Map<string, CountGroup>> {
  if (productIds.length === 0) return new Map();
  const rows = await executor.select({
    id: inventoryRecordsTable.id, productId: inventoryRecordsTable.productId, cycleId: inventoryRecordsTable.cycleId,
    recordDate: inventoryRecordsTable.recordDate, createdAt: inventoryRecordsTable.createdAt,
    physicalCount: inventoryRecordsTable.physicalCount, previousBalance: inventoryRecordsTable.previousBalance,
    supersededAt: inventoryRecordsTable.supersededAt,
  }).from(inventoryRecordsTable).where(inArray(inventoryRecordsTable.productId, productIds));
  return groupCounts(rows);
}

/** Datos del conteo que se guardan en la auditoría para poder ver el antes y el después. */
const auditSnapshot = (r: InventoryRow) => ({
  productId: r.productId, recordDate: r.recordDate, previousBalance: r.previousBalance, physicalCount: r.physicalCount,
  location: r.location, missingLabel: r.missingLabel, notes: r.notes, responsible: r.responsible,
});

type Files = { [fieldname: string]: Express.Multer.File[] };

function buildInventoryPhotoName(productLabel: string, date: string, boxIndex: number, ext: string): string {
  const slug = productLabel
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .slice(0, 30)
    .replace(/^_|_$/g, "");
  const d = date.replace(/-/g, "");
  return `inv_${slug}_${d}_caja${boxIndex}${ext}`;
}

async function uploadBoxPhotos(files: Files, productLabel: string, date: string): Promise<(string | null)[]> {
  const urls: (string | null)[] = [];
  for (let i = 0; i < 5; i++) {
    const fieldFiles = files[`photo${i}`];
    if (fieldFiles && fieldFiles.length > 0) {
      try {
        const file = fieldFiles[0]!;
        await validateMimeType(file.buffer, "image");
        const ext = "." + (file.mimetype.split("/")[1] ?? "jpg").replace("jpeg", "jpg");
        const fileName = buildInventoryPhotoName(productLabel, date, i + 1, ext);
        const { url } = await uploadFileToDrive(file.buffer, fileName, file.mimetype);
        urls.push(url);
      } catch (err) {
        logger.warn({ err }, `Photo upload failed for box ${i}`);
        urls.push(null);
      }
    } else {
      urls.push(null);
    }
  }
  return urls;
}

// ── Live Progress ──────────────────────────────────────────────────────────────
// Progreso en tiempo real basado en registros de inventario (no depende de ciclos)

router.get("/progress", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const type = req.query.type as string | undefined;

  // Total productos activos en el almacén
  const productConditions = [eq(productsTable.status, "active")];
  if (warehouse && warehouse !== "all") productConditions.push(eq(productsTable.warehouse, warehouse));
  if (type) productConditions.push(eq(productsTable.type, type));

  const [totalProducts] = await db.select({ total: count() })
    .from(productsTable)
    .where(and(...productConditions));

  // Con un ciclo activo solo cuenta lo pesado en ese ciclo; si no, cualquier conteo.
  // NOTA: Usamos p.warehouse en vez de ir.warehouse porque la columna warehouse
  // en inventory_records se agregó después (migración 0002, DEFAULT 'General').
  const filters = [sql`p.status = 'active'`, sql`ir.superseded_at IS NULL`, sql`ir.physical_count IS NOT NULL`];
  if (warehouse && warehouse !== "all") filters.push(sql`p.warehouse = ${warehouse}`);
  if (type) filters.push(sql`p.type = ${type}`);
  const inventoriedResult = await db.execute(sql`
    SELECT COUNT(DISTINCT ir.product_id)::int AS inventoried
    FROM inventory_records ir
    INNER JOIN products p ON p.id = ir.product_id
    LEFT JOIN LATERAL (
      SELECT c.id FROM inventory_cycles c
      WHERE c.warehouse = p.warehouse AND c.status = 'active'
      ORDER BY c.created_at DESC LIMIT 1
    ) active ON true
    WHERE ${sql.join(filters, sql` AND `)}
      AND (active.id IS NULL OR ir.cycle_id = active.id)
  `);
  const inventoried = (inventoriedResult.rows[0] as { inventoried: number } | undefined)?.inventoried ?? 0;
  const total = Number(totalProducts?.total ?? 0);
  const pending = Math.max(0, total - inventoried);
  const percentage = total > 0 ? Math.round((inventoried / total) * 100) : 0;

  res.json({
    totalProducts: total,
    inventoried,
    pending,
    percentage,
  });
}));

// ── Stats ─────────────────────────────────────────────────────────────────────
// Optimizado: una sola consulta SQL agregada en vez de N iteraciones en JS.

router.get("/stats", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const warehouseCond = warehouse && warehouse !== "all"
    ? sql`AND p.warehouse = ${warehouse}`
    : sql``;

  const result = await db.execute(sql`
    WITH latest AS (${currentCountsSql})
    SELECT
      COUNT(*)::int AS total_products,
      COUNT(*) FILTER (WHERE l.product_id IS NULL)::int AS without_records,
      COUNT(*) FILTER (
        WHERE l.product_id IS NOT NULL AND l.physical_count IS NOT NULL
          AND ABS(l.physical_count - l.previous_balance) < 0.01
      )::int AS exact,
      COUNT(*) FILTER (
        WHERE l.product_id IS NOT NULL AND l.physical_count IS NOT NULL
          AND (l.physical_count - l.previous_balance) >= 0.01
      )::int AS surplus,
      COUNT(*) FILTER (
        WHERE l.product_id IS NOT NULL AND l.physical_count IS NOT NULL
          AND (l.physical_count - l.previous_balance) <= -0.01
      )::int AS shortage
    FROM products p
    LEFT JOIN latest l ON l.product_id = p.id
    WHERE p.status = 'active' ${warehouseCond}
  `);

  const row = result.rows[0] as Record<string, number> | undefined;
  const totalProducts = row?.total_products ?? 0;
  const withoutRecords = row?.without_records ?? 0;
  const exact = row?.exact ?? 0;
  const surplus = row?.surplus ?? 0;
  const shortage = row?.shortage ?? 0;

  res.json({ totalProducts, withoutRecords, exact, withDifference: surplus + shortage, surplus, shortage });
}));

// ── List ──────────────────────────────────────────────────────────────────────

router.get("/", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const { page, limit, offset } = parsePagination(req.query as Record<string, unknown>);
  const conditions: ReturnType<typeof and>[] = [];
  if (warehouse && warehouse !== "all") {
    conditions.push(eq(inventoryRecordsTable.warehouse, warehouse) as any);
  }
  if (req.query.productId) {
    conditions.push(eq(inventoryRecordsTable.productId, req.query.productId as string) as any);
  }
  const condition = conditions.length > 0 ? and(...conditions) : undefined;

  const [countResult, records] = await Promise.all([
    db.select({ total: count() }).from(inventoryRecordsTable).where(condition),
    db.select()
      .from(inventoryRecordsTable)
      .innerJoin(productsTable, eq(inventoryRecordsTable.productId, productsTable.id))
      .where(condition)
      .orderBy(desc(inventoryRecordsTable.createdAt), desc(inventoryRecordsTable.id))
      .limit(limit)
      .offset(offset),
  ]);
  // Flatten joined result — extract inventory record only
  const flatRecords = records.map(r => r.inventory_records);
  const total = countResult[0]?.total ?? 0;

  if (flatRecords.length === 0) {
    res.json({ data: [], total, page, limit });
    return;
  }

  const ids = flatRecords.map(r => r.id);

  const boxes = await db.select().from(inventoryBoxesTable)
    .where(inArray(inventoryBoxesTable.inventoryRecordId, ids))
    .orderBy(inventoryBoxesTable.inventoryRecordId, inventoryBoxesTable.boxNumber);

  const boxMap = new Map<string, typeof boxes>();
  for (const box of boxes) {
    if (!boxMap.has(box.inventoryRecordId)) boxMap.set(box.inventoryRecordId, []);
    boxMap.get(box.inventoryRecordId)!.push(box);
  }

  const productIds = [...new Set(flatRecords.map(r => r.productId))];
  const lcRows = await db.select({
    productId: inventoryRecordsTable.productId,
    lastConsumptionDate: max(inventoryRecordsTable.recordDate),
  })
    .from(inventoryRecordsTable)
    .where(inArray(inventoryRecordsTable.productId, productIds))
    .groupBy(inventoryRecordsTable.productId);

  const groups = await loadCountGroups(db, productIds);

  // Conteos abiertos cuyo saldo ya no es el último que se cargó.
  const activeCycles = new Map((await db.select({ id: inventoryCyclesTable.id, warehouse: inventoryCyclesTable.warehouse })
    .from(inventoryCyclesTable).where(eq(inventoryCyclesTable.status, "active"))).map(cycle => [cycle.warehouse, cycle.id]));
  const balances = new Map<string, Awaited<ReturnType<typeof loadLatestBalances>>>();
  for (const name of new Set(flatRecords.map(r => r.warehouse))) balances.set(name, await loadLatestBalances(db, name));
  const alerts = new Set(activeCycles.size === 0 ? [] : (await db.select({ productId: inventoryCycleProductsTable.productId })
    .from(inventoryCycleProductsTable)
    .where(and(
      inArray(inventoryCycleProductsTable.cycleId, [...activeCycles.values()]),
      inArray(inventoryCycleProductsTable.productId, productIds),
      eq(inventoryCycleProductsTable.status, "consumption_alert"),
    ))).map(row => row.productId));
  const productById = new Map(records.map(r => [r.products.id, r.products]));
  const balanceChange = (r: InventoryRow) => {
    const group = groups.get(r.id);
    if (!group || !isOpenCount(r, activeCycles.get(r.warehouse))) return null;
    const product = productById.get(r.productId)!;
    return balanceChangeOf(group, balances.get(r.warehouse)?.get(balanceKey(product.type, product.code)), alerts.has(r.productId));
  };

  const lcMap = new Map<string, string>();
  for (const row of lcRows) {
    if (row.lastConsumptionDate) lcMap.set(row.productId, row.lastConsumptionDate);
  }

  res.json({
    data: flatRecords.map(r => ({
      ...r,
      boxes: boxMap.get(r.id) ?? [],
      // Total del producto (todas sus partes) y diferencia contra el sistema.
      countGroup: groups.get(r.id) ?? null,
      balanceChange: balanceChange(r),
      lastConsumptionDate: lcMap.get(r.productId) ?? null,
    })),
    total,
    page,
    limit,
  });
}));

// ── Lo ya contado de un producto ─────────────────────────────────────────────
// Alimenta el aviso del formulario: qué partes hay, cuánto suman y si toca recontar.

router.get("/product-count", requireAuth, asyncHandler(async (req, res) => {
  const productId = String(req.query.productId ?? "");
  const date = typeof req.query.date === "string" && isIsoDate(req.query.date) ? req.query.date : todayPeru();
  const [product] = await db.select().from(productsTable).where(eq(productsTable.id, productId)).limit(1);
  if (!product) { res.status(404).json({ error: "Producto no encontrado" }); return; }

  const [cycle] = await db.select({ id: inventoryCyclesTable.id, name: inventoryCyclesTable.name })
    .from(inventoryCyclesTable)
    .where(and(eq(inventoryCyclesTable.warehouse, product.warehouse), eq(inventoryCyclesTable.status, "active")))
    .orderBy(desc(inventoryCyclesTable.createdAt)).limit(1);
  const [cycleProduct] = cycle ? await db.select({ status: inventoryCycleProductsTable.status })
    .from(inventoryCycleProductsTable)
    .where(and(eq(inventoryCycleProductsTable.cycleId, cycle.id), eq(inventoryCycleProductsTable.productId, productId)))
    .limit(1) : [];

  const parts = await db.select({
    id: inventoryRecordsTable.id, recordDate: inventoryRecordsTable.recordDate,
    physicalCount: inventoryRecordsTable.physicalCount, location: inventoryRecordsTable.location,
    countedBy: usersTable.name,
  }).from(inventoryRecordsTable)
    .leftJoin(usersTable, eq(inventoryRecordsTable.registeredBy, usersTable.id))
    .where(and(
      eq(inventoryRecordsTable.productId, productId),
      eq(inventoryRecordsTable.warehouse, product.warehouse),
      isNull(inventoryRecordsTable.supersededAt),
      isNotNull(inventoryRecordsTable.physicalCount),
      cycle
        ? eq(inventoryRecordsTable.cycleId, cycle.id)
        : and(isNull(inventoryRecordsTable.cycleId), eq(inventoryRecordsTable.recordDate, date)),
    ))
    .orderBy(asc(inventoryRecordsTable.recordDate), asc(inventoryRecordsTable.createdAt));

  const balance = (await loadLatestBalances(db, product.warehouse)).get(balanceKey(product.type, product.code));
  res.json({
    cycle: cycle ?? null,
    parts,
    total: round3(parts.reduce((sum, part) => sum + Number(part.physicalCount), 0)),
    systemBalance: balance?.quantity ?? null,
    balanceDate: balance?.balanceDate ?? null,
    needsRecount: cycleProduct?.status === "consumption_alert",
  });
}));

// ── Avance del conteo ────────────────────────────────────────────────────────
// Qué ubicaciones y productos ya tienen conteo vigente en el ciclo activo (o en
// la fecha de hoy, si no hay ciclo) y cuál fue el último registro.

router.get("/count-context", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = String(req.query.warehouse ?? "");
  if (!warehouse) { res.status(400).json({ error: "Indica el almacén." }); return; }

  const [cycle] = await db.select({
    id: inventoryCyclesTable.id, name: inventoryCyclesTable.name,
    totalProducts: inventoryCyclesTable.totalProducts, countedProducts: inventoryCyclesTable.countedProducts,
  }).from(inventoryCyclesTable)
    .where(and(eq(inventoryCyclesTable.warehouse, warehouse), eq(inventoryCyclesTable.status, "active")))
    .orderBy(desc(inventoryCyclesTable.createdAt)).limit(1);

  const records = await db.select({
    productId: inventoryRecordsTable.productId, physicalCount: inventoryRecordsTable.physicalCount,
    locationId: inventoryRecordsTable.locationId, location: inventoryRecordsTable.location,
    countedAt: inventoryRecordsTable.createdAt, countedBy: usersTable.name,
  }).from(inventoryRecordsTable)
    .leftJoin(usersTable, eq(inventoryRecordsTable.registeredBy, usersTable.id))
    .where(and(
      eq(inventoryRecordsTable.warehouse, warehouse),
      isNull(inventoryRecordsTable.supersededAt),
      isNotNull(inventoryRecordsTable.physicalCount),
      cycle
        ? eq(inventoryRecordsTable.cycleId, cycle.id)
        : and(isNull(inventoryRecordsTable.cycleId), eq(inventoryRecordsTable.recordDate, todayPeru())),
    ))
    .orderBy(desc(inventoryRecordsTable.createdAt), desc(inventoryRecordsTable.id));

  const products = new Map<string, number>();
  // Las escritas a mano no tienen id: se agrupan por su texto.
  const locations = new Map<string, { locationId: string | null; label: string; productIds: Set<string>; countedAt: Date; countedBy: string | null }>();
  for (const record of records) { // del más reciente al más antiguo
    products.set(record.productId, round3((products.get(record.productId) ?? 0) + Number(record.physicalCount)));
    const label = record.location?.trim() ?? "";
    if (!record.locationId && !label) continue;
    const key = record.locationId ?? `text:${label.toLocaleLowerCase()}`;
    const used = locations.get(key);
    if (used) used.productIds.add(record.productId);
    else locations.set(key, {
      locationId: record.locationId, label, productIds: new Set([record.productId]),
      countedAt: record.countedAt, countedBy: record.countedBy,
    });
  }

  res.json({
    cycle: cycle ?? null,
    products: [...products].map(([productId, total]) => ({ productId, total })),
    // La primera es la última que se usó.
    locations: [...locations.values()].map(({ productIds, ...location }) => ({ ...location, products: productIds.size })),
  });
}));

// ── Template ───────────────────────────────────────────────────────────────────

const IMPORT_TEMPLATE_HEADERS = [
  "almacen",
  "tipo",
  "codigo",
  "cantidad_fisica",
  "ubicacion",
  "observaciones",
  "peso_caja",
  "lote_caja",
];

router.get("/template", requireAuth, asyncHandler(async (_req, res) => {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(
    [Object.fromEntries(IMPORT_TEMPLATE_HEADERS.map(h => [h, ""]))],
    { header: IMPORT_TEMPLATE_HEADERS }
  );
  ws["!cols"] = IMPORT_TEMPLATE_HEADERS.map(() => ({ wch: 22 }));
  // Add a sample row
  XLSX.utils.sheet_add_aoa(ws, [["General", "Q", "ABC-001", "50.5", "Rack A / Nivel 2", "Inventario nocturno", "25.0", "LOTE-001"]], { origin: "A2" });
  XLSX.utils.book_append_sheet(wb, ws, "Inventario");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="plantilla_inventario.xlsx"');
  res.send(buf);
}));

// ── Single ────────────────────────────────────────────────────────────────────

router.get("/:id", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const records = await db.select().from(inventoryRecordsTable)
    .where(eq(inventoryRecordsTable.id, id as string)).limit(1);
  if (records.length === 0) { res.status(404).json({ error: "Registro no encontrado" }); return; }
  const boxes = await db.select().from(inventoryBoxesTable)
    .where(eq(inventoryBoxesTable.inventoryRecordId, id as string))
    .orderBy(inventoryBoxesTable.boxNumber);
  res.json({ ...records[0], boxes });
}));

// ── Create ────────────────────────────────────────────────────────────────────

router.post(
  "/",
  requireAuth,
  requireRole("supervisor", "admin", "operator"),
  boxUpload,
  asyncHandler(async (req, res) => {
    const authedReq = req as AuthenticatedRequest;
    const parsed = inventorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" });
      return;
    }
    const data = parsed.data;

    let boxEntries: BoxInput[] = [];
    let physicalCount: number | null = null;
    try {
      if (data.boxesData) ({ boxes: boxEntries, netWeight: physicalCount } = parseBoxes(data.boxesData));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    if (physicalCount === null) {
      if (data.confirmZero) physicalCount = 0;
      else if (data.physicalCount) {
        physicalCount = parseQuantity(data.physicalCount);
        // Un cero sin confirmar suele ser un formulario con lote o foto pero sin peso.
        if (physicalCount === null || physicalCount <= 0) physicalCount = null;
      }
    }
    if (physicalCount === null) {
      res.status(400).json({ error: "Ingresa el peso de al menos una caja. Si no hay producto, marca \"Sin stock\"." });
      return;
    }
    physicalCount = round3(physicalCount);

    const [product] = await db.select({ code: productsTable.code, name: productsTable.name, type: productsTable.type, warehouse: productsTable.warehouse })
      .from(productsTable).where(eq(productsTable.id, data.productId)).limit(1);
    if (!product) { res.status(400).json({ error: "El producto seleccionado no existe." }); return; }
    if (product.warehouse !== data.warehouse) {
      res.status(400).json({ error: `El producto ${product.code} pertenece al almacén ${product.warehouse}, no a ${data.warehouse}.` });
      return;
    }
    if (data.locationId) {
      const [location] = await db.select({ id: locationsTable.id }).from(locationsTable)
        .where(and(eq(locationsTable.id, data.locationId), eq(locationsTable.warehouse, data.warehouse), eq(locationsTable.isActive, true))).limit(1);
      if (!location) { res.status(400).json({ error: "La ubicación seleccionada no está activa o no pertenece al almacén elegido." }); return; }
    }

    // El formulario reintenta si se corta la red: si ese envío ya se guardó, se responde con él.
    const answerIfAlreadySaved = async (): Promise<boolean> => {
      if (!data.clientRequestId) return false;
      const [saved] = await db.select().from(inventoryRecordsTable)
        .where(eq(inventoryRecordsTable.clientRequestId, data.clientRequestId)).limit(1);
      if (!saved) return false;
      if (saved.productId !== data.productId || saved.physicalCount !== physicalCount) {
        res.status(409).json({ error: `Este conteo ya se había guardado con ${saved.physicalCount}. Cierra el formulario y corrígelo desde el historial.` });
        return true;
      }
      const boxes = await db.select().from(inventoryBoxesTable)
        .where(eq(inventoryBoxesTable.inventoryRecordId, saved.id)).orderBy(inventoryBoxesTable.boxNumber);
      res.status(200).json({ ...saved, boxes, alreadySaved: true });
      return true;
    };
    if (await answerIfAlreadySaved()) return;

    const files = (req.files ?? {}) as Files;
    const photoUrls = await uploadBoxPhotos(files, product.code, data.recordDate);
    let legacyPhotoUrl: string | null = null;
    if (files["photo"]?.[0]) {
      try {
        const file = files["photo"][0]!;
        await validateMimeType(file.buffer, "image");
        const ext = "." + (file.mimetype.split("/")[1] ?? "jpg").replace("jpeg", "jpg");
        const { url } = await uploadFileToDrive(file.buffer, buildInventoryPhotoName(product.code, data.recordDate, 0, ext), file.mimetype);
        legacyPhotoUrl = url;
      } catch { logger.warn("Legacy photo upload failed"); }
    }
    const photoWarnings = photoUrls.filter((url, i) => url === null && files[`photo${i}`]?.[0]).length;

    const id = generateId();
    try {
      const { created, boxes, replaced } = await db.transaction(async (tx) => {
        const cycle = await lockActiveCycle(tx, data.warehouse);
        const balance = (await loadLatestBalances(tx, data.warehouse)).get(balanceKey(product.type, product.code));

        let cycleProduct: { status: string } | undefined;
        if (cycle) {
          [cycleProduct] = await tx.select({ status: inventoryCycleProductsTable.status }).from(inventoryCycleProductsTable)
            .where(and(eq(inventoryCycleProductsTable.cycleId, cycle.id), eq(inventoryCycleProductsTable.productId, data.productId))).limit(1);
          if (!cycleProduct) {
            // Producto creado después de iniciar el ciclo.
            await tx.insert(inventoryCycleProductsTable).values({
              id: generateId(), cycleId: cycle.id, productId: data.productId,
              initialQuantity: balance?.quantity ?? null, initialUltimoConsumo: balance?.ultimoConsumo ?? null,
              initialBalanceBatchId: balance?.batchId ?? null,
            });
          }
        }

        // Si NOW reportó consumo después del conteo, las partes anteriores ya no valen.
        const mode = data.countMode ?? (cycleProduct?.status === "consumption_alert" ? "replace" : "add");
        const replacedCount = mode === "replace"
          ? await supersedeCounts(tx, { productId: data.productId, warehouse: data.warehouse, cycleId: cycle?.id ?? null, recordDate: data.recordDate })
          : 0;

        const roundRows = await tx.execute(sql`SELECT id FROM inventory_rounds WHERE warehouse = ${data.warehouse} AND status = 'active' LIMIT 1`);
        const roundId = (roundRows.rows as { id: string }[])[0]?.id ?? null;

        const [record] = await tx.insert(inventoryRecordsTable).values({
          id,
          roundId,
          cycleId: cycle?.id ?? null,
          clientRequestId: data.clientRequestId ?? null,
          warehouse: data.warehouse,
          productId: data.productId,
          recordDate: data.recordDate,
          responsible: data.responsible || null,
          // Manda el saldo del servidor; el del formulario pudo quedar desactualizado.
          previousBalance: balance?.quantity ?? parseQuantity(data.previousBalance ?? "0") ?? 0,
          finalBalance: physicalCount!,
          physicalCount,
          photoUrl: photoUrls[0] ?? legacyPhotoUrl,
          location: data.location || null,
          locationId: data.locationId ?? null,
          missingLabel: data.missingLabel,
          notes: data.notes,
          registeredBy: authedReq.userId,
        }).returning();

        const boxRows = boxEntries.flatMap((box, i) => !box.weight && !box.lot && !photoUrls[i] ? [] : [{
          id: generateId(), inventoryRecordId: id, boxNumber: i + 1,
          weight: box.weight || null, tare: box.tare || null, lot: box.lot || null, photoUrl: photoUrls[i] ?? null,
        }]);
        if (boxRows.length) await tx.insert(inventoryBoxesTable).values(boxRows);

        if (cycle) {
          await recalcCycleProduct(tx, cycle.id, data.productId, { balance });
          await refreshCycleCounters(tx, cycle.id);
        }
        return { created: record!, boxes: boxRows, replaced: replacedCount };
      });

      void writeAuditLog({
        userId: authedReq.userId, action: "create", resource: "inventory_record", resourceId: id,
        details: { ...auditSnapshot(created), replacedRecords: replaced }, ipAddress: req.ip as string,
      });
      res.status(201).json({ ...created, boxes, replaced, ...(photoWarnings > 0 ? { photoWarnings } : {}) });
    } catch (err) {
      // Dos envíos simultáneos del mismo formulario: el segundo choca con el índice único.
      if (isUniqueViolation(err) && await answerIfAlreadySaved()) return;
      throw err;
    }
  })
);

// ── Update ────────────────────────────────────────────────────────────────────

router.put(
  "/:id",
  requireAuth,
  requireRole("supervisor", "admin", "operator"),
  boxUpload,
  asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const authedReq = req as AuthenticatedRequest;
    const parsed = inventoryUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" });
      return;
    }
    const { boxesData, physicalCount: physicalText, previousBalance: balanceText, ...fields } = parsed.data;

    const [existing] = await db.select().from(inventoryRecordsTable).where(eq(inventoryRecordsTable.id, id)).limit(1);
    if (!existing) { res.status(404).json({ error: "Registro no encontrado" }); return; }
    if (existing.supersededAt) {
      res.status(409).json({ error: "Este registro fue reemplazado por un reconteo y ya no se edita." });
      return;
    }
    if (fields.warehouse && fields.warehouse !== existing.warehouse) {
      res.status(400).json({ error: "No se puede mover un conteo a otro almacén. Elimínalo y regístralo de nuevo." });
      return;
    }

    let previousBalance = existing.previousBalance;
    if (balanceText !== undefined && balanceText !== "") {
      const value = parseQuantity(balanceText);
      if (value === null) { res.status(400).json({ error: "El saldo del sistema no es un número válido." }); return; }
      if (value !== existing.previousBalance && authedReq.userRole === "operator") {
        res.status(403).json({ error: "Solo un supervisor puede cambiar el saldo del sistema de un conteo." });
        return;
      }
      previousBalance = value;
    }

    const productId = fields.productId ?? existing.productId;
    const [product] = await db.select({ code: productsTable.code, warehouse: productsTable.warehouse })
      .from(productsTable).where(eq(productsTable.id, productId)).limit(1);
    if (productId !== existing.productId && product?.warehouse !== existing.warehouse) {
      res.status(400).json({ error: "El producto elegido no pertenece al almacén de este conteo." });
      return;
    }
    if (fields.locationId) {
      const [location] = await db.select({ id: locationsTable.id }).from(locationsTable)
        .where(and(eq(locationsTable.id, fields.locationId), eq(locationsTable.warehouse, existing.warehouse), eq(locationsTable.isActive, true))).limit(1);
      if (!location) { res.status(400).json({ error: "La ubicación seleccionada no está activa o no pertenece al almacén elegido." }); return; }
    }

    let boxEntries: BoxInput[] | undefined;
    let physicalCount: number | null = existing.physicalCount;
    try {
      const boxes = boxesData !== undefined ? parseBoxes(boxesData) : undefined;
      boxEntries = boxes?.boxes;
      if (boxes && boxes.netWeight !== null) physicalCount = boxes.netWeight;
      else if (physicalText !== undefined) {
        physicalCount = parseQuantity(physicalText);
        if (physicalCount === null || physicalCount < 0) throw new Error("El conteo físico no es un número válido.");
      } else if (boxes) throw new Error("Ingresa el peso de las cajas o el conteo físico.");
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    const files = (req.files ?? {}) as Files;
    const productLabel = product?.code ?? productId;
    const dateForPhoto = fields.recordDate ?? existing.recordDate;
    const boxPhotoUrls = boxEntries ? await uploadBoxPhotos(files, productLabel, dateForPhoto) : [];
    const photoWarnings = boxPhotoUrls.filter((url, i) => url === null && files[`photo${i}`]?.[0]).length;

    try {
      const updated = await db.transaction(async (tx) => {
        // Se bloquea el ciclo primero, igual que al registrar, y se vuelve a comprobar que siga abierto.
        const cycle = existing.cycleId ? await lockCycle(tx, existing.cycleId) : undefined;
        if (cycle && cycle.status !== "active") throw new CountError(409, "El ciclo de este conteo está cerrado y ya no se puede modificar.");

        const [record] = await tx.update(inventoryRecordsTable).set({
          ...fields, previousBalance, physicalCount, finalBalance: physicalCount ?? existing.finalBalance, updatedAt: new Date(),
        }).where(and(eq(inventoryRecordsTable.id, id), isNull(inventoryRecordsTable.supersededAt))).returning();
        if (!record) throw new CountError(409, "El registro cambió mientras lo editabas. Actualiza la página.");

        if (boxEntries) {
          const currentBoxes = await tx.select().from(inventoryBoxesTable).where(eq(inventoryBoxesTable.inventoryRecordId, id));
          const boxesByNumber = new Map(currentBoxes.map(box => [box.boxNumber, box]));
          await tx.delete(inventoryBoxesTable).where(eq(inventoryBoxesTable.inventoryRecordId, id));
          const replacementBoxes = boxEntries.flatMap((box, index) => {
            const current = box.sourceBoxNumber ? boxesByNumber.get(box.sourceBoxNumber) : undefined;
            const savedPhoto = boxPhotoUrls[index] || (box.removePhoto ? null : current?.photoUrl ?? null);
            if (!box.weight && !box.lot && !savedPhoto) return [];
            return [{
              id: generateId(), inventoryRecordId: id, boxNumber: index + 1,
              weight: box.weight || null, tare: box.tare || null, lot: box.lot || null, photoUrl: savedPhoto,
            }];
          });
          if (replacementBoxes.length) await tx.insert(inventoryBoxesTable).values(replacementBoxes);
        }

        if (cycle) {
          for (const affected of new Set([existing.productId, record.productId])) await recalcCycleProduct(tx, cycle.id, affected);
          await refreshCycleCounters(tx, cycle.id);
        }
        return record;
      });

      const before = auditSnapshot(existing);
      const after = auditSnapshot(updated);
      const changes = Object.fromEntries((Object.keys(before) as (keyof typeof before)[])
        .filter(key => (before[key] ?? "") !== (after[key] ?? ""))
        .map(key => [key, { before: before[key], after: after[key] }]));
      void writeAuditLog({ userId: authedReq.userId, action: "update", resource: "inventory_record", resourceId: id, details: { changes }, ipAddress: req.ip as string });
      res.json({ ...updated, ...(photoWarnings > 0 ? { photoWarnings } : {}) });
    } catch (err) {
      if (err instanceof CountError) { res.status(err.status).json({ error: err.message }); return; }
      throw err;
    }
  })
);

// ── Actualizar saldo ──────────────────────────────────────────────────────────
// Vuelve a comparar lo ya contado con el último saldo cargado, sin pesar otra vez.
// El valor sale del servidor: nadie escribe el saldo a mano.

router.post(
  "/:id/refresh-balance",
  requireAuth,
  requireRole("supervisor", "admin"),
  asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const authedReq = req as AuthenticatedRequest;
    try {
      const result = await db.transaction(async (tx) => {
        const [found] = await tx.select({ warehouse: inventoryRecordsTable.warehouse }).from(inventoryRecordsTable).where(eq(inventoryRecordsTable.id, id)).limit(1);
        if (!found) throw new CountError(404, "Registro no encontrado");
        const cycle = await lockActiveCycle(tx, found.warehouse);
        const [record] = await tx.select().from(inventoryRecordsTable).where(eq(inventoryRecordsTable.id, id)).limit(1);
        if (!record) throw new CountError(404, "Registro no encontrado");
        if (record.supersededAt) throw new CountError(409, "Este registro fue reemplazado por un reconteo.");
        if (!isOpenCount(record, cycle?.id)) throw new CountError(409, "Este conteo es de un inventario ya cerrado. Su saldo no se actualiza.");

        const [product] = await tx.select().from(productsTable).where(eq(productsTable.id, record.productId)).limit(1);
        const balance = product && (await loadLatestBalances(tx, record.warehouse)).get(balanceKey(product.type, product.code));
        if (!balance) throw new CountError(409, "El último saldo cargado no incluye este producto.");

        // Todas las partes del producto se comparan con el mismo saldo.
        await tx.update(inventoryRecordsTable).set({ previousBalance: balance.quantity, updatedAt: new Date() })
          .where(and(
            eq(inventoryRecordsTable.productId, record.productId), eq(inventoryRecordsTable.warehouse, record.warehouse),
            isNull(inventoryRecordsTable.supersededAt),
            record.cycleId
              ? eq(inventoryRecordsTable.cycleId, record.cycleId)
              : and(isNull(inventoryRecordsTable.cycleId), eq(inventoryRecordsTable.recordDate, record.recordDate)),
          ));
        if (record.cycleId) {
          await recalcCycleProduct(tx, record.cycleId, record.productId, { balance });
          await refreshCycleCounters(tx, record.cycleId);
        }
        const group = (await loadCountGroups(tx, [record.productId])).get(id);
        return { before: record.previousBalance, balance, difference: group?.difference ?? null };
      });
      void writeAuditLog({
        userId: authedReq.userId, action: "update", resource: "inventory_record", resourceId: id,
        details: { reason: "refresh_balance", changes: { previousBalance: { before: result.before, after: result.balance.quantity } }, balanceDate: result.balance.balanceDate },
        ipAddress: req.ip as string,
      });
      res.json({ previousBalance: result.balance.quantity, balanceDate: result.balance.balanceDate, difference: result.difference });
    } catch (err) {
      if (err instanceof CountError) { res.status(err.status).json({ error: err.message }); return; }
      throw err;
    }
  })
);

// ── Delete ────────────────────────────────────────────────────────────────────

router.delete(
  "/:id",
  requireAuth,
  requireRole("supervisor", "admin"),
  asyncHandler(async (req, res) => {
    const authedReq = req as AuthenticatedRequest;
    const id = req.params.id as string;
    const [existing] = await db.select().from(inventoryRecordsTable).where(eq(inventoryRecordsTable.id, id)).limit(1);
    if (!existing) { res.status(404).json({ error: "Registro no encontrado" }); return; }
    const boxes = await db.select().from(inventoryBoxesTable).where(eq(inventoryBoxesTable.inventoryRecordId, id));
    try {
      await db.transaction(async (tx) => {
        const cycle = existing.cycleId ? await lockCycle(tx, existing.cycleId) : undefined;
        if (cycle && cycle.status !== "active") throw new CountError(409, "El ciclo de este conteo está cerrado y ya no se puede modificar.");
        await tx.delete(inventoryRecordsTable).where(eq(inventoryRecordsTable.id, id));
        if (cycle) {
          await recalcCycleProduct(tx, cycle.id, existing.productId);
          await refreshCycleCounters(tx, cycle.id);
        }
      });
    } catch (err) {
      if (err instanceof CountError) { res.status(err.status).json({ error: err.message }); return; }
      throw err;
    }
    void writeAuditLog({
      userId: authedReq.userId, action: "delete", resource: "inventory_record", resourceId: id,
      details: { deleted: auditSnapshot(existing), boxes: boxes.map(({ boxNumber, weight, tare, lot }) => ({ boxNumber, weight, tare, lot })) },
      ipAddress: req.ip as string,
    });
    res.json({ message: "Registro eliminado" });
  })
);

// ── Import ─────────────────────────────────────────────────────────────────────
// El archivo es el conteo completo de los productos que contiene: las filas del
// mismo producto se suman y reemplazan lo contado antes. Así, subir dos veces el
// mismo archivo no duplica cantidades.

const uploadImport = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.post(
  "/import",
  requireAuth,
  requireRole("supervisor", "admin", "operator"),
  uploadImport.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: "No se recibió ningún archivo" });
      return;
    }

    const authedReq = req as AuthenticatedRequest;
    const defaultWarehouse = (req.query.warehouse as string) || (req.body.warehouse as string) || "General";
    const recordDate = (req.query.date as string) || todayPeru();
    if (!isIsoDate(recordDate)) { res.status(400).json({ error: "La fecha del conteo no es válida." }); return; }

    let rawRows: Record<string, unknown>[];
    try {
      rawRows = parseExcelBuffer(req.file.buffer).rawRows;
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
      return;
    }

    const headers = normalizeHeaders(rawRows);
    const missingCols = ["codigo", "cantidad_fisica"].filter((col) => !headers.includes(col));
    if (missingCols.length > 0) {
      res.status(400).json({ error: `Columnas requeridas faltantes: ${missingCols.join(", ")}`, missing: missingCols });
      return;
    }

    const normalizedRows = rawRows.map((row) => Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k.toLowerCase().trim().replace(/\s+/g, "_"), v]),
    ) as Record<string, unknown>);

    const allCodes = [...new Set(normalizedRows.map(r => String(r.codigo ?? "").trim()).filter(Boolean))];
    const productMap = new Map<string, Array<{ id: string; code: string; name: string; warehouse: string; type: string | null }>>();
    if (allCodes.length > 0) {
      const products = await db.select({ id: productsTable.id, code: productsTable.code, name: productsTable.name, warehouse: productsTable.warehouse, type: productsTable.type })
        .from(productsTable)
        .where(inArray(productsTable.code, allCodes));
      for (const p of products) {
        const key = `${p.warehouse.toLowerCase()}::${p.code.toLowerCase()}`;
        productMap.set(key, [...(productMap.get(key) ?? []), p]);
      }
    }

    const inserted: Array<{ code: string; productName: string; quantity: string }> = [];
    const errors: Array<{ row: number; code: string; error: string }> = [];
    const rowsToCreate: Array<{
      warehouse: string; productId: string; code: string; type: string | null; physicalCount: number;
      location: string | null; notes: string | null; boxWeight: string | null; boxLot: string | null;
    }> = [];

    for (let i = 0; i < normalizedRows.length; i++) {
      const row = normalizedRows[i]!;
      const rowNum = i + 2;
      const code = String(row.codigo ?? "").trim();
      const rowWarehouse = String(row.almacen ?? "").trim() || defaultWarehouse;
      const rowType = String(row.tipo ?? "").trim().toUpperCase();

      if (!code) {
        errors.push({ row: rowNum, code: "(vacío)", error: "El campo 'codigo' es obligatorio" });
        continue;
      }
      if (rowWarehouse === "all") {
        errors.push({ row: rowNum, code, error: "Indica el almacén en cada fila cuando la vista está en Todos los almacenes" });
        continue;
      }

      const candidates = productMap.get(`${rowWarehouse.toLowerCase()}::${code.toLowerCase()}`) ?? [];
      const matches = rowType ? candidates.filter(p => (p.type ?? "").toUpperCase() === rowType) : candidates;
      if (matches.length === 0) {
        errors.push({ row: rowNum, code, error: `Producto no encontrado en el almacén ${rowWarehouse}${rowType ? ` con tipo ${rowType}` : ""}` });
        continue;
      }
      if (matches.length > 1) {
        errors.push({ row: rowNum, code, error: "El código está repetido en este almacén; agrega la columna tipo para identificar el producto" });
        continue;
      }
      const product = matches[0]!;

      const quantity = parseQuantity(row.cantidad_fisica);
      if (quantity === null || quantity < 0) {
        errors.push({ row: rowNum, code, error: `Cantidad no reconocida: "${String(row.cantidad_fisica ?? "")}". Escribe solo el número, por ejemplo 1470.50` });
        continue;
      }
      const boxText = String(row.peso_caja ?? "").trim();
      const boxWeight = boxText ? parseQuantity(row.peso_caja) : null;
      if (boxText && (boxWeight === null || boxWeight < 0)) {
        errors.push({ row: rowNum, code, error: `Peso de caja no reconocido: "${boxText}"` });
        continue;
      }

      rowsToCreate.push({
        warehouse: product.warehouse,
        productId: product.id,
        code: product.code,
        type: product.type,
        physicalCount: round3(quantity),
        location: String(row.ubicacion ?? "").trim() || null,
        notes: String(row.observaciones ?? "").trim() || null,
        boxWeight: boxWeight === null ? null : String(boxWeight),
        boxLot: String(row.lote_caja ?? "").trim() || null,
      });
      inserted.push({ code: product.code, productName: product.name, quantity: String(round3(quantity)) });
    }

    // Si un producto tiene una fila con error, no se reemplaza su conteo con un total incompleto.
    const failedCodes = new Set(errors.map(e => e.code.toLowerCase()));
    const complete = rowsToCreate.filter(row => !failedCodes.has(row.code.toLowerCase()));
    for (const code of new Set(rowsToCreate.filter(row => failedCodes.has(row.code.toLowerCase())).map(row => row.code))) {
      errors.push({ row: 0, code, error: "No se importó ninguna fila de este producto porque otra de sus filas tiene un error" });
    }

    let replaced = 0;
    if (complete.length > 0) {
      const [author] = await db.select({ name: usersTable.name }).from(usersTable).where(eq(usersTable.id, authedReq.userId)).limit(1);
      await db.transaction(async (tx) => {
        for (const warehouse of [...new Set(complete.map(row => row.warehouse))].sort()) {
          const rows = complete.filter(row => row.warehouse === warehouse);
          const cycle = await lockActiveCycle(tx, warehouse);
          const balances = await loadLatestBalances(tx, warehouse);
          const productIds = [...new Set(rows.map(row => row.productId))];
          for (const productId of productIds) {
            replaced += await supersedeCounts(tx, { productId, warehouse, cycleId: cycle?.id ?? null, recordDate });
          }
          const records = rows.map(row => ({
            id: generateId(), warehouse, cycleId: cycle?.id ?? null, productId: row.productId, recordDate,
            responsible: author?.name ?? null,
            previousBalance: balances.get(balanceKey(row.type, row.code))?.quantity ?? 0,
            physicalCount: row.physicalCount, finalBalance: row.physicalCount,
            location: row.location, notes: row.notes, registeredBy: authedReq.userId,
          }));
          await tx.insert(inventoryRecordsTable).values(records);
          const boxes = rows.flatMap((row, i) => row.boxWeight || row.boxLot
            ? [{ id: generateId(), inventoryRecordId: records[i]!.id, boxNumber: 1, weight: row.boxWeight, lot: row.boxLot }] : []);
          if (boxes.length) await tx.insert(inventoryBoxesTable).values(boxes);

          if (cycle) {
            for (const productId of productIds) {
              const row = rows.find(r => r.productId === productId)!;
              const balance = balances.get(balanceKey(row.type, row.code));
              await tx.insert(inventoryCycleProductsTable).values({
                id: generateId(), cycleId: cycle.id, productId,
                initialQuantity: balance?.quantity ?? null, initialUltimoConsumo: balance?.ultimoConsumo ?? null,
                initialBalanceBatchId: balance?.batchId ?? null,
              }).onConflictDoNothing();
              await recalcCycleProduct(tx, cycle.id, productId, { balance });
            }
            await refreshCycleCounters(tx, cycle.id);
          }
        }
      });
    }

    void writeAuditLog({ userId: authedReq.userId, action: "create", resource: "inventory_import", details: { inserted: complete.length, replaced, errors: errors.length }, ipAddress: req.ip as string });

    res.json({
      inserted: complete.length,
      replaced,
      errors,
      total: normalizedRows.length,
      data: inserted.filter(row => !failedCodes.has(row.code.toLowerCase())),
    });
  })
);

export default router;
