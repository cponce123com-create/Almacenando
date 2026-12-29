import { Router } from "express";
import { db } from "@workspace/db";
import {
  inventoryCyclesTable,
  inventoryCycleProductsTable,
  productsTable,
  balanceRecordsTable,
  inventoryRecordsTable,
  inventoryBoxesTable,
  inventoryRoundsTable,
  inventoryResetArchivesTable,
  usersTable,
} from "@workspace/db";
import { eq, and, desc, asc, count, sql, inArray, isNull, gte } from "drizzle-orm";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../lib/auth.js";
import { generateId } from "../lib/id.js";
import { z } from "zod/v4";
import { asyncHandler } from "../lib/async-handler.js";
import { writeAuditLog } from "../lib/audit.js";
import { parsePagination } from "../lib/pagination.js";
import { todayPeru } from "../lib/date.js";
import { productCategory } from "../lib/product-category.js";
import {
  balanceKey, loadLatestBalances, lockCycle, recalcCycleProduct, refreshCycleCounters,
} from "../lib/inventory-count.js";

/**
 * Ciclos de Inventario
 * GET /inventory-cycles, POST /inventory-cycles, GET /inventory-cycles/:id,
 * PATCH /inventory-cycles/:id, POST /inventory-cycles/:id/close,
 * GET /inventory-cycles/:id/progress, GET /inventory-cycles/:id/recommendations
 * PATCH /inventory-cycles/:id/products/:productId
 * GET /inventory-cycles/history, GET /inventory-cycles/:id/summary
 */

const router = Router();

/** Estados con conteo físico hecho; los verificados y los alertados también tienen diferencia. */
const COUNTED_STATUSES = ["counted", "verified", "consumption_alert"] as const;

const STATUS_KEYS: Record<string, "consumptionAlert" | "withoutMovement" | undefined> = {
  consumption_alert: "consumptionAlert", without_movement: "withoutMovement",
};

const createCycleSchema = z.object({
  warehouse: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  startDate: z.string().min(1),
  endDate: z.string().optional(),
});

const updateProductStatusSchema = z.object({
  status: z.enum(["pending", "counted", "verified", "skipped"]),
  physicalCount: z.string().optional(),
  notes: z.string().optional(),
  inventoryRecordId: z.string().optional(),
});

// ── List cycles ─────────────────────────────────────────────────────────────

router.get("/", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const { page, limit, offset } = parsePagination(req.query as Record<string, unknown>);

  const condition = warehouse && warehouse !== "all"
    ? eq(inventoryCyclesTable.warehouse, warehouse)
    : undefined;

  const [{ total }] = await db.select({ total: count() }).from(inventoryCyclesTable).where(condition);

  const cycles = await db.select().from(inventoryCyclesTable)
    .where(condition)
    .orderBy(desc(inventoryCyclesTable.createdAt))
    .limit(limit)
    .offset(offset);

  res.json({ data: cycles, total, page, limit });
}));

// ── Get single cycle ────────────────────────────────────────────────────────

router.get("/active", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const condition = warehouse && warehouse !== "all"
    ? and(
        eq(inventoryCyclesTable.status, "active"),
        eq(inventoryCyclesTable.warehouse, warehouse)
      )
    : eq(inventoryCyclesTable.status, "active");

  const [cycle] = await db.select().from(inventoryCyclesTable)
    .where(condition)
    .orderBy(desc(inventoryCyclesTable.createdAt))
    .limit(1);

  if (!cycle) {
    res.json(null);
    return;
  }

  // Get progress stats
  const statusCounts = await db.select({
    status: inventoryCycleProductsTable.status,
    count: count(),
  })
    .from(inventoryCycleProductsTable)
    .where(eq(inventoryCycleProductsTable.cycleId, cycle.id))
    .groupBy(inventoryCycleProductsTable.status);

  const stats = {
    pending: 0,
    counted: 0,
    verified: 0,
    consumptionAlert: 0,
    withoutMovement: 0,
    skipped: 0,
    total: 0,
  };

  for (const s of statusCounts) {
    const key = STATUS_KEYS[s.status] ?? s.status as keyof typeof stats;
    if (key in stats) stats[key] = Number(s.count);
    stats.total += Number(s.count);
  }

  res.json({ ...cycle, stats });
}));

// ── Create cycle ────────────────────────────────────────────────────────────

router.post("/", requireAuth, requireRole("supervisor", "admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const parsed = createCycleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" });
    return;
  }

  const { warehouse } = parsed.data;
  const id = generateId();

  // Check if there's already an active cycle for this warehouse
  const [existing] = await db.select({ id: inventoryCyclesTable.id })
    .from(inventoryCyclesTable)
    .where(and(
      eq(inventoryCyclesTable.warehouse, warehouse),
      eq(inventoryCyclesTable.status, "active")
    ))
    .limit(1);

  if (existing) {
    res.status(409).json({
      error: `Ya existe un ciclo activo para el almacén ${warehouse}. Ciérralo antes de crear uno nuevo.`,
      existingCycleId: existing.id,
    });
    return;
  }

  // Get all active products in this warehouse to populate the cycle
  const products = await db.select({
    id: productsTable.id,
    code: productsTable.code,
    warehouse: productsTable.warehouse,
    type: productsTable.type,
  })
    .from(productsTable)
    .where(and(
      eq(productsTable.warehouse, warehouse),
      eq(productsTable.status, "active"),
      eq(productsTable.type, "Q"),
    ));

  if (products.length === 0) {
    res.status(400).json({ error: `No hay productos activos en el almacén ${warehouse}` });
    return;
  }

  const balanceByCode = await loadLatestBalances(db, warehouse);

  // Get latest inventory record date per product for priority calculation
  const lastInventories = await db.execute(sql`
    SELECT DISTINCT ON (ir.product_id)
      ir.product_id, ir.record_date
    FROM inventory_records ir
    JOIN products p ON p.id = ir.product_id AND p.warehouse = ${warehouse}
    ORDER BY ir.product_id, ir.record_date DESC
  `);

  const inventoryDateMap = new Map<string, string>();
  for (const row of lastInventories.rows as { product_id: string; record_date: string }[]) {
    inventoryDateMap.set(row.product_id, row.record_date);
  }

  const today = todayPeru();

  // Build cycle products with priority: higher priority = more urgent to count
  const cycleProducts = products.map((p) => {
    const balance = balanceByCode.get(balanceKey(p.type, p.code));
    const lastInvDate = inventoryDateMap.get(p.id);
    const balanceBatchId = balance?.batchId ?? null;
    const initialQty = balance?.quantity ?? null;
    const ultimoConsumo = balance?.ultimoConsumo ?? null;

    // Priority calculation:
    // Primary: days since last consumption (ultimo_consumo).
    //   More days sin movimiento = higher priority.
    //   Products without consumption data get moderate priority.
    // Secondary: never inventoried gets a boost.
    let priority = 0;

    if (ultimoConsumo && ultimoConsumo > "2013-01-01") {
      const daysSinceConsumo = Math.floor(
        (new Date(today).getTime() - new Date(ultimoConsumo).getTime()) / 86400000
      );
      // ~1 point per week, max 80 for very old consumption
      priority = Math.min(Math.floor(daysSinceConsumo / 7), 80);
    } else {
      // No consumption date or default date → sin dato de movimiento
      priority = 50;
    }

    // Boost for products never inventoried (secondary factor)
    if (!lastInvDate) {
      priority = Math.max(priority, 70);
    }

    return {
      id: generateId(),
      cycleId: id,
      productId: p.id,
      initialBalanceBatchId: balanceBatchId,
      initialQuantity: initialQty,
      initialUltimoConsumo: ultimoConsumo,
      status: "pending" as const,
      priority,
    };
  });

  await db.transaction(async (tx) => {
    const [cycle] = await tx.insert(inventoryCyclesTable).values({
      id,
      warehouse,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      startDate: parsed.data.startDate,
      endDate: parsed.data.endDate ?? null,
      totalProducts: cycleProducts.length,
      createdBy: req.userId,
    }).returning();

    // Batch insert cycle products
    await tx.insert(inventoryCycleProductsTable).values(cycleProducts);

    res.status(201).json(cycle);
  });
}));

// ── Reset Q1 inventory and start a clean chemical count board ───────────────

router.post("/reset", requireAuth, requireRole("admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const confirmation = z.object({ confirmation: z.literal("REINICIAR Q1") }).safeParse(req.body);
  if (!confirmation.success) {
    res.status(400).json({ error: "Para confirmar, escribe REINICIAR Q1." });
    return;
  }

  const products = await db.select({
    id: productsTable.id,
    code: productsTable.code,
    type: productsTable.type,
  }).from(productsTable).where(and(
    eq(productsTable.warehouse, "Q1"),
    eq(productsTable.status, "active"),
    eq(productsTable.type, "Q"),
  ));
  if (products.length === 0) {
    res.status(400).json({ error: "No hay productos Q activos en el maestro del almacén Q1." });
    return;
  }

  const cycleId = generateId();
  const archiveId = generateId();
  const today = todayPeru();
  const result = await db.transaction(async (tx) => {
    const recordIdResult = await tx.execute(sql`
      SELECT ir.id
      FROM inventory_records ir
      LEFT JOIN products p ON p.id = ir.product_id
      WHERE ir.warehouse = 'Q1' OR p.warehouse = 'Q1'
    `);
    const recordIds = (recordIdResult.rows as { id: string }[]).map(row => row.id);
    const inventoryRecords = recordIds.length
      ? await tx.select().from(inventoryRecordsTable).where(inArray(inventoryRecordsTable.id, recordIds))
      : [];
    const inventoryBoxes = recordIds.length
      ? await tx.select().from(inventoryBoxesTable).where(inArray(inventoryBoxesTable.inventoryRecordId, recordIds))
      : [];
    const inventoryCycles = await tx.select().from(inventoryCyclesTable)
      .where(eq(inventoryCyclesTable.warehouse, "Q1"));
    const cycleIds = inventoryCycles.map(cycle => cycle.id);
    const inventoryCycleProducts = cycleIds.length
      ? await tx.select().from(inventoryCycleProductsTable).where(inArray(inventoryCycleProductsTable.cycleId, cycleIds))
      : [];
    const inventoryRounds = await tx.select().from(inventoryRoundsTable)
      .where(eq(inventoryRoundsTable.warehouse, "Q1"));

    const snapshot = await tx.execute(sql`
      WITH latest_snapshot AS (
        SELECT batch_id, balance_date
        FROM balance_records
        WHERE warehouse = 'Q1'
        ORDER BY balance_date DESC, created_at DESC, id DESC
        LIMIT 1
      )
      SELECT br.code, br.type,
        SUM(br.quantity)::text AS quantity,
        MAX(br.ultimo_consumo)::text AS ultimo_consumo,
        MAX(br.batch_id) AS batch_id
      FROM balance_records br
      JOIN latest_snapshot s
        ON br.balance_date = s.balance_date
       AND br.batch_id IS NOT DISTINCT FROM s.batch_id
      WHERE br.warehouse = 'Q1' AND br.type = 'Q'
      GROUP BY br.code, br.type
    `);
    const balanceByCode = new Map<string, { quantity: number | null; lastConsumption: string | null; batchId: string | null }>();
    for (const row of snapshot.rows as { code: string; type: string; quantity: string | null; ultimo_consumo: string | null; batch_id: string | null }[]) {
      balanceByCode.set(`${row.type}::${row.code}`, {
        quantity: row.quantity === null ? null : Number(row.quantity),
        lastConsumption: row.ultimo_consumo,
        batchId: row.batch_id,
      });
    }

    const cycleProducts = products.map(product => {
      const balance = balanceByCode.get(`Q::${product.code}`);
      const daysInactive = balance?.lastConsumption
        ? Math.max(0, Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${balance.lastConsumption}T00:00:00Z`)) / 86_400_000))
        : null;
      const priority = daysInactive === null ? 500
        : daysInactive >= 365 ? 400
          : daysInactive >= 270 ? 300
            : daysInactive >= 180 ? 200
              : daysInactive >= 90 ? 100 : daysInactive;
      return {
        id: generateId(),
        cycleId,
        productId: product.id,
        initialBalanceBatchId: balance?.batchId ?? null,
        initialQuantity: balance?.quantity ?? null,
        initialUltimoConsumo: balance?.lastConsumption ?? null,
        status: "pending" as const,
        priority,
      };
    });

    const hasExistingInventory = inventoryRecords.length > 0 || inventoryCycles.length > 0 || inventoryRounds.length > 0;
    if (hasExistingInventory) {
      await tx.insert(inventoryResetArchivesTable).values({
        id: archiveId,
        warehouse: "Q1",
        archivedBy: req.userId!,
        inventoryRecordCount: inventoryRecords.length,
        inventoryCycleCount: inventoryCycles.length,
        inventoryRoundCount: inventoryRounds.length,
        payload: { inventoryRecords, inventoryBoxes, inventoryRounds, inventoryCycles, inventoryCycleProducts },
      });
    }

    if (cycleIds.length) await tx.delete(inventoryCyclesTable).where(inArray(inventoryCyclesTable.id, cycleIds));
    if (recordIds.length) await tx.delete(inventoryRecordsTable).where(inArray(inventoryRecordsTable.id, recordIds));
    await tx.delete(inventoryRoundsTable).where(eq(inventoryRoundsTable.warehouse, "Q1"));

    const [cycle] = await tx.insert(inventoryCyclesTable).values({
      id: cycleId,
      warehouse: "Q1",
      name: `Conteo cíclico Q1 · ${today}`,
      description: "Tablero de conteo físico de químicos, priorizado por último consumo registrado.",
      startDate: today,
      totalProducts: cycleProducts.length,
      createdBy: req.userId!,
    }).returning();
    await tx.insert(inventoryCycleProductsTable).values(cycleProducts);

    return {
      cycle,
      archived: { id: hasExistingInventory ? archiveId : null, records: inventoryRecords.length, cycles: inventoryCycles.length, rounds: inventoryRounds.length },
      productCount: cycleProducts.length,
    };
  });

  void writeAuditLog({
    userId: req.userId,
    action: "delete",
    resource: "inventory_q1_reset",
    resourceId: result.archived.id ?? cycleId,
    details: { warehouse: "Q1", archiveId: result.archived.id, ...result.archived, newCycleId: cycleId, newProductCount: result.productCount },
    ipAddress: req.ip,
  });

  res.json({
    message: "Inventario Q1 reiniciado. Se guardó un respaldo y se creó un tablero limpio.",
    archiveId: result.archived.id,
    archived: result.archived,
    cycle: result.cycle,
    productCount: result.productCount,
  });
}));

// ── Get cycle progress ──────────────────────────────────────────────────────

router.get("/:id/progress", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const status = req.query.status as string | undefined;
  const search = req.query.search as string | undefined;

  const [cycle] = await db.select().from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .limit(1);

  if (!cycle) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }

  // Build conditions
  const conditions = [eq(inventoryCycleProductsTable.cycleId, id as string)];
  if (status && status !== "all") conditions.push(eq(inventoryCycleProductsTable.status, status));

  // Get cycle products with product info
  let query = db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .where(and(...conditions))
    .orderBy(
      asc(productsTable.code),
    );
  let results = await query;

  // Client-side search filter (code/name)
  if (search) {
    const q = search.toLowerCase();
    results = results.filter(r =>
      r.product.code.toLowerCase().includes(q) ||
      r.product.name.toLowerCase().includes(q)
    );
  }

  // Stats
  const statusCounts = await db.select({
    status: inventoryCycleProductsTable.status,
    count: count(),
  })
    .from(inventoryCycleProductsTable)
    .where(eq(inventoryCycleProductsTable.cycleId, id as string))
    .groupBy(inventoryCycleProductsTable.status);

  const stats = {
    pending: 0, counted: 0, verified: 0, consumptionAlert: 0,
    withoutMovement: 0, skipped: 0, total: 0,
  };

  for (const s of statusCounts) {
    const key = STATUS_KEYS[s.status] ?? s.status as keyof typeof stats;
    if (key in stats) stats[key] = Number(s.count);
    stats.total += Number(s.count);
  }

  const currentSnapshot = await db.execute(sql`
    WITH latest_snapshot AS (
      SELECT batch_id, balance_date
      FROM balance_records
      WHERE warehouse = ${cycle.warehouse}
      ORDER BY balance_date DESC, created_at DESC, id DESC
      LIMIT 1
    )
    SELECT br.type, br.code,
      SUM(br.quantity)::text AS quantity,
      MAX(br.balance_date)::text AS balance_date,
      MAX(br.ultimo_consumo)::text AS ultimo_consumo,
      STRING_AGG(DISTINCT NULLIF(CONCAT_WS(' · ', br.location_summary, br.zone_summary), ''), ', ') AS locations
    FROM balance_records br
    JOIN latest_snapshot s
      ON br.balance_date = s.balance_date
     AND br.batch_id IS NOT DISTINCT FROM s.batch_id
    WHERE br.warehouse = ${cycle.warehouse}
    GROUP BY br.type, br.code
  `);
  const currentByCode = new Map<string, { quantity: number; balanceDate: string | null; lastConsumption: string | null; locations: string | null }>();
  for (const row of currentSnapshot.rows as { type: string | null; code: string; quantity: string; balance_date: string | null; ultimo_consumo: string | null; locations: string | null }[]) {
    currentByCode.set(`${row.type ?? ""}::${row.code}`, {
      quantity: Number(row.quantity),
      balanceDate: row.balance_date,
      lastConsumption: row.ultimo_consumo,
      locations: row.locations,
    });
  }

  // Cuántos pesajes vigentes suman el conteo de cada producto, y cuándo fue el último.
  const partRows = await db.execute(sql`
    SELECT product_id, COUNT(*)::int AS parts, (EXTRACT(EPOCH FROM MAX(created_at)) * 1000)::float8 AS counted_at
    FROM inventory_records
    WHERE cycle_id = ${cycle.id} AND superseded_at IS NULL AND physical_count IS NOT NULL
    GROUP BY product_id
  `);
  const partsByProduct = new Map((partRows.rows as { product_id: string; parts: number; counted_at: number }[]).map(row => [row.product_id, row]));

  res.json({
    cycle,
    stats,
    products: results.map(r => ({
      ...r.cp,
      countParts: partsByProduct.get(r.product.id)?.parts ?? 0,
      countedAt: partsByProduct.has(r.product.id) ? new Date(partsByProduct.get(r.product.id)!.counted_at).toISOString() : null,
      code: r.product.code,
      productName: r.product.name,
      unit: r.product.unit,
      warehouse: r.product.warehouse,
      location: currentByCode.get(`${r.product.type ?? ""}::${r.product.code}`)?.locations ?? r.product.location,
      category: productCategory(r.product),
      hazardClass: r.product.hazardClass,
      currentQuantity: currentByCode.get(`${r.product.type ?? ""}::${r.product.code}`)?.quantity ?? null,
      currentBalanceDate: currentByCode.get(`${r.product.type ?? ""}::${r.product.code}`)?.balanceDate ?? null,
      currentUltimoConsumo: currentByCode.get(`${r.product.type ?? ""}::${r.product.code}`)?.lastConsumption ?? null,
    })),
  });
}));

// ── Get recommendations (next N products to count) ─────────────────────────

router.get("/:id/recommendations", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const limit = parseInt(req.query.limit as string) || 5;

  const [cycle] = await db.select().from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .limit(1);

  if (!cycle) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }

  // Get top N pending products ordered by priority descending
  const pending = await db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      eq(inventoryCycleProductsTable.status, "pending")
    ))
    .orderBy(
      desc(inventoryCycleProductsTable.priority),
      productsTable.code
    )
    .limit(limit);

  const recommendations = pending.map(r => ({
    ...r.cp,
    code: r.product.code,
    productName: r.product.name,
    unit: r.product.unit,
    location: r.product.location,
    category: productCategory(r.product),
  }));

  // Summary
  const totalPending = await db.select({ total: count() })
    .from(inventoryCycleProductsTable)
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      eq(inventoryCycleProductsTable.status, "pending")
    ));

  res.json({
    recommendations,
    totalPending: Number(totalPending[0]?.total ?? 0),
    suggestedCount: Math.min(limit, Number(totalPending[0]?.total ?? 0)),
  });
}));

// ── Update product status in cycle (mark as counted) ─────────────────────

router.patch("/:id/products/:productId", requireAuth, requireRole("supervisor", "admin", "operator"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const { id, productId } = req.params;
  const parsed = updateProductStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Datos inválidos" });
    return;
  }

  if (parsed.data.status === "verified" && req.userRole === "operator") {
    res.status(403).json({ error: "Solo supervisores pueden verificar conteos." });
    return;
  }

  const [cycle] = await db.select({ status: inventoryCyclesTable.status })
    .from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .limit(1);
  if (!cycle) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }
  if (cycle.status !== "active") {
    res.status(409).json({ error: "El ciclo está cerrado y ya no se puede modificar." });
    return;
  }

  const [existing] = await db.select()
    .from(inventoryCycleProductsTable)
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      eq(inventoryCycleProductsTable.productId, productId as string)
    ))
    .limit(1);

  if (!existing) {
    res.status(404).json({ error: "Producto no encontrado en el ciclo" });
    return;
  }

  if (parsed.data.status === "verified" && (existing.status !== "counted" || existing.physicalCount === null)) {
    res.status(409).json({ error: "Solo se puede verificar un producto con conteo físico y sin alertas pendientes." });
    return;
  }

  const updateData: Record<string, unknown> = {
    status: parsed.data.status,
    updatedAt: new Date(),
  };

  if (parsed.data.status === "counted") {
    updateData.countedDate = todayPeru();
    updateData.countedBy = req.userId;
    if (parsed.data.physicalCount !== undefined) {
      const physicalCount = Number(parsed.data.physicalCount);
      if (!Number.isFinite(physicalCount)) {
        res.status(400).json({ error: "El peso físico debe ser un número válido." });
        return;
      }
      updateData.physicalCount = physicalCount;
      if (existing.initialQuantity !== null) {
        updateData.difference = physicalCount - existing.initialQuantity;
      }
    }
    if (parsed.data.inventoryRecordId) {
      updateData.inventoryRecordId = parsed.data.inventoryRecordId;
    }
  }

  if (parsed.data.notes) {
    updateData.notes = parsed.data.notes;
  }

  await db.update(inventoryCycleProductsTable)
    .set(updateData)
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      eq(inventoryCycleProductsTable.productId, productId as string)
    ));

  await db.transaction(tx => refreshCycleCounters(tx, id as string));

  void writeAuditLog({
    userId: req.userId,
    action: "update",
    resource: "inventory_cycle_product",
    resourceId: `${id}::${productId}`,
    details: { status: parsed.data.status },
    ipAddress: req.ip,
  });

  res.json({ message: "Producto actualizado en el ciclo" });
}));

// ── Mark products as "without movement" (batch) ─────────────────────────

router.post("/:id/detect-no-movement", requireAuth, requireRole("supervisor", "admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const { batchId } = req.body as { batchId?: string };

  const [cycle] = await db.select().from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .limit(1);

  if (!cycle) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }
  if (cycle.status !== "active") { res.status(409).json({ error: "El ciclo está cerrado y ya no se puede modificar." }); return; }

  // Get all pending products in this cycle with their current balance info
  const pendingProducts = await db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      eq(inventoryCycleProductsTable.status, "pending")
    ));

  if (pendingProducts.length === 0) {
    res.json({ message: "No hay productos pendientes en el ciclo", marked: 0 });
    return;
  }

  // Compare complete snapshots: sum the product rows across its locations.
  const latestBalances = batchId
    ? await db.execute(sql`
        SELECT br.type, br.code,
          SUM(br.quantity)::text AS quantity,
          MAX(br.ultimo_consumo)::text AS ultimo_consumo,
          MAX(br.batch_id) AS batch_id
        FROM balance_records br
        WHERE br.warehouse = ${cycle.warehouse} AND br.batch_id = ${batchId}
        GROUP BY br.type, br.code
      `)
    : await db.execute(sql`
        WITH latest_snapshot AS (
          SELECT batch_id, balance_date
          FROM balance_records
          WHERE warehouse = ${cycle.warehouse}
          ORDER BY balance_date DESC, created_at DESC, id DESC
          LIMIT 1
        )
        SELECT br.type, br.code,
          SUM(br.quantity)::text AS quantity,
          MAX(br.ultimo_consumo)::text AS ultimo_consumo,
          MAX(br.batch_id) AS batch_id
        FROM balance_records br
        JOIN latest_snapshot s
          ON br.balance_date = s.balance_date
         AND br.batch_id IS NOT DISTINCT FROM s.batch_id
        WHERE br.warehouse = ${cycle.warehouse}
        GROUP BY br.type, br.code
      `);

  const balanceMap = new Map<string, { quantity: string | null; ultimoConsumo: string | null; batch_id: string | null }>();
  for (const row of latestBalances.rows as { type: string | null; code: string; quantity: string | null; ultimo_consumo: string | null; batch_id: string | null }[]) {
    balanceMap.set(`${row.type ?? ""}::${row.code}`, { quantity: row.quantity, ultimoConsumo: row.ultimo_consumo, batch_id: row.batch_id });
  }

  let marked = 0;
  const updates: Array<{ productId: string; update: Record<string, unknown> }> = [];

  for (const { cp, product } of pendingProducts) {
    const currentBalance = balanceMap.get(`${product.type ?? ""}::${product.code}`);
    if (!currentBalance) continue;

    // Check: same ultimo_consumo AND same quantity → no movement
    const initialUC = cp.initialUltimoConsumo;
    const currentUC = currentBalance.ultimoConsumo;
    const initialQty = cp.initialQuantity;
    const currentQty = currentBalance.quantity ? parseFloat(currentBalance.quantity) : null;

    const sameConsumo = initialUC && currentUC && initialUC === currentUC;
    const sameQuantity = initialQty !== null && currentQty !== null &&
      Math.abs(initialQty - currentQty) < 0.001;

    if (sameConsumo && sameQuantity) {
      updates.push({
        productId: product.id,
        update: {
          status: "without_movement",
          finalUltimoConsumo: currentUC,
          finalQuantity: currentQty,
          finalBalanceBatchId: currentBalance.batch_id,
          updatedAt: new Date(),
        },
      });
      marked++;
    }
  }

  // Apply batch updates
  for (const { productId, update } of updates) {
    await db.update(inventoryCycleProductsTable)
      .set(update)
      .where(and(
        eq(inventoryCycleProductsTable.cycleId, id as string),
        eq(inventoryCycleProductsTable.productId, productId)
      ));
  }

  await db.transaction(tx => refreshCycleCounters(tx, id as string));

  void writeAuditLog({
    userId: req.userId,
    action: "update",
    resource: "inventory_cycle_detect_no_movement",
    resourceId: id as string,
    details: { marked },
    ipAddress: req.ip,
  });

  res.json({
    message: `Se marcaron ${marked} productos como "sin movimiento"`,
    marked,
    total: pendingProducts.length,
  });
}));

// ── Recalcular el ciclo ──────────────────────────────────────────────────────
// Vuelve a sumar los registros de ESTE ciclo. Los conteos anteriores a su inicio
// no entran. Conserva verificaciones y alertas de consumo cuando nada cambió.

router.post("/:id/sync", requireAuth, requireRole("supervisor", "admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const id = req.params.id as string;

  const result = await db.transaction(async (tx) => {
    const cycle = await lockCycle(tx, id);
    if (!cycle) return { status: 404, error: "Ciclo no encontrado" } as const;
    if (cycle.status !== "active") return { status: 400, error: "El ciclo ya está cerrado. No se puede sincronizar." } as const;

    // Registros hechos durante el ciclo que quedaron sin vincular.
    await tx.update(inventoryRecordsTable).set({ cycleId: cycle.id }).where(and(
      eq(inventoryRecordsTable.warehouse, cycle.warehouse),
      isNull(inventoryRecordsTable.cycleId),
      gte(inventoryRecordsTable.createdAt, cycle.createdAt),
    ));

    const counted = await tx.selectDistinct({ productId: inventoryRecordsTable.productId, code: productsTable.code, type: productsTable.type })
      .from(inventoryRecordsTable)
      .innerJoin(productsTable, eq(inventoryRecordsTable.productId, productsTable.id))
      .where(eq(inventoryRecordsTable.cycleId, cycle.id));
    const inCycle = await tx.select({
      productId: inventoryCycleProductsTable.productId, inventoryRecordId: inventoryCycleProductsTable.inventoryRecordId,
    }).from(inventoryCycleProductsTable).where(eq(inventoryCycleProductsTable.cycleId, cycle.id));
    const known = new Set(inCycle.map(row => row.productId));

    const missing = counted.filter(row => !known.has(row.productId));
    if (missing.length > 0) {
      const balances = await loadLatestBalances(tx, cycle.warehouse);
      await tx.insert(inventoryCycleProductsTable).values(missing.map(row => {
        const balance = balances.get(balanceKey(row.type, row.code));
        return {
          id: generateId(), cycleId: cycle.id, productId: row.productId,
          initialQuantity: balance?.quantity ?? null, initialUltimoConsumo: balance?.ultimoConsumo ?? null,
          initialBalanceBatchId: balance?.batchId ?? null,
        };
      }));
    }

    // También los que apuntan a un registro que no es de este ciclo: vuelven a pendiente.
    const toRecalc = new Set([
      ...counted.map(row => row.productId),
      ...inCycle.filter(row => row.inventoryRecordId !== null).map(row => row.productId),
    ]);
    for (const productId of toRecalc) await recalcCycleProduct(tx, cycle.id, productId);
    const counters = await refreshCycleCounters(tx, cycle.id);
    return { status: 200, synced: toRecalc.size - missing.length, added: missing.length, counters } as const;
  });

  if (result.status !== 200) { res.status(result.status).json({ error: result.error }); return; }
  const { synced, added, counters } = result;

  void writeAuditLog({
    userId: req.userId,
    action: "sync",
    resource: "inventory_cycle",
    resourceId: id,
    details: { synced, added },
    ipAddress: req.ip,
  });

  res.json({
    message: `Ciclo recalculado: ${synced} actualizados, ${added} agregados`,
    synced, added,
    totalProducts: counters.totalProducts,
    countedProducts: counters.countedProducts,
    withoutMovement: counters.withoutMovement,
  });
}));

// ── Close cycle ─────────────────────────────────────────────────────────────

router.post("/:id/close", requireAuth, requireRole("supervisor", "admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const id = req.params.id as string;
  const markPendingAsSkipped = req.body?.markPendingAsSkipped === true;

  const result = await db.transaction(async (tx) => {
    const cycle = await lockCycle(tx, id);
    if (!cycle) return { status: 404, error: "Ciclo no encontrado" } as const;
    if (cycle.status !== "active") return { status: 400, error: "El ciclo ya está cerrado" } as const;
    if (markPendingAsSkipped) {
      await tx.update(inventoryCycleProductsTable).set({ status: "skipped", updatedAt: new Date() })
        .where(and(eq(inventoryCycleProductsTable.cycleId, id), inArray(inventoryCycleProductsTable.status, ["pending", "assigned"])));
    }
    const counters = await refreshCycleCounters(tx, id);
    const [updated] = await tx.update(inventoryCyclesTable)
      .set({ status: "closed", endDate: todayPeru(), closedBy: req.userId, closedAt: new Date(), updatedAt: new Date() })
      .where(eq(inventoryCyclesTable.id, id))
      .returning();
    return { status: 200, updated, counters } as const;
  });
  if (result.status !== 200) { res.status(result.status).json({ error: result.error }); return; }
  const { updated, counters } = result;

  // ── Get critical differences (top 10) ──
  const criticalProducts = await db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      inArray(inventoryCycleProductsTable.status, [...COUNTED_STATUSES]),
      sql`ABS(${inventoryCycleProductsTable.difference}) >= 0.01`
    ))
    .orderBy(sql`ABS(${inventoryCycleProductsTable.difference}) DESC`)
    .limit(10);

  const criticalDifferences = criticalProducts.map(r => ({
    code: r.product.code,
    productName: r.product.name,
    unit: r.product.unit,
    initialQuantity: r.cp.initialQuantity,
    physicalCount: r.cp.physicalCount,
    difference: r.cp.difference,
  }));

  void writeAuditLog({
    userId: req.userId,
    action: "close",
    resource: "inventory_cycle",
    resourceId: id as string,
    details: { pending: counters.pending, skipped: counters.skipped, counted: counters.countedProducts, withoutMovement: counters.withoutMovement, consumptionAlert: counters.consumptionAlert, criticalCount: criticalDifferences.length },
    ipAddress: req.ip,
  });

  res.json({
    ...updated,
    pendingProducts: counters.pending,
    skippedProducts: counters.skipped,
    consumptionAlerts: counters.consumptionAlert,
    criticalDifferences,
  });
}));

// ── History ─────────────────────────────────────────────────────────────────

router.get("/history", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = req.query.warehouse as string | undefined;
  const { page, limit, offset } = parsePagination(req.query as Record<string, unknown>);

  const conditions = [eq(inventoryCyclesTable.status, "closed")];
  if (warehouse && warehouse !== "all") {
    conditions.push(eq(inventoryCyclesTable.warehouse, warehouse));
  }

  const [{ total }] = await db.select({ total: count() })
    .from(inventoryCyclesTable)
    .where(and(...conditions));

  const cycles = await db.select({
    id: inventoryCyclesTable.id,
    warehouse: inventoryCyclesTable.warehouse,
    name: inventoryCyclesTable.name,
    description: inventoryCyclesTable.description,
    startDate: inventoryCyclesTable.startDate,
    endDate: inventoryCyclesTable.endDate,
    totalProducts: inventoryCyclesTable.totalProducts,
    countedProducts: inventoryCyclesTable.countedProducts,
    withoutMovement: inventoryCyclesTable.withoutMovement,
    closedAt: inventoryCyclesTable.closedAt,
    createdAt: inventoryCyclesTable.createdAt,
    closedByName: usersTable.name,
  })
    .from(inventoryCyclesTable)
    .leftJoin(usersTable, eq(inventoryCyclesTable.closedBy, usersTable.id))
    .where(and(...conditions))
    .orderBy(desc(inventoryCyclesTable.closedAt))
    .limit(limit)
    .offset(offset);

  // Los omitidos al cerrar y los que quedaron con consumo posterior no son pendientes.
  const statusRows = cycles.length > 0 ? await db.select({
    cycleId: inventoryCycleProductsTable.cycleId, status: inventoryCycleProductsTable.status, count: count(),
  }).from(inventoryCycleProductsTable)
    .where(inArray(inventoryCycleProductsTable.cycleId, cycles.map(c => c.id)))
    .groupBy(inventoryCycleProductsTable.cycleId, inventoryCycleProductsTable.status) : [];
  const countOf = (cycleId: string, ...statuses: string[]) => statusRows
    .filter(row => row.cycleId === cycleId && statuses.includes(row.status)).reduce((sum, row) => sum + Number(row.count), 0);
  const data = cycles.map(c => ({
    ...c,
    pending: countOf(c.id, "pending", "assigned"),
    skipped: countOf(c.id, "skipped"),
    consumptionAlert: countOf(c.id, "consumption_alert"),
  }));

  res.json({ data, total, page, limit });
}));

// ── Summary ─────────────────────────────────────────────────────────────────

router.get("/:id/summary", requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [cycle] = await db.select().from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .limit(1);

  if (!cycle) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }

  // ── Stats ──
  const statusCounts = await db.select({
    status: inventoryCycleProductsTable.status,
    count: count(),
  })
    .from(inventoryCycleProductsTable)
    .where(eq(inventoryCycleProductsTable.cycleId, id as string))
    .groupBy(inventoryCycleProductsTable.status);

  const stats = {
    pending: 0, counted: 0, verified: 0, consumptionAlert: 0,
    withoutMovement: 0, skipped: 0, total: 0,
  };
  for (const s of statusCounts) {
    const key = STATUS_KEYS[s.status] ?? s.status as keyof typeof stats;
    if (key in stats) stats[key] = Number(s.count);
    stats.total += Number(s.count);
  }

  // ── Difference analysis ──
  const productsWithCount = await db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .where(and(
      eq(inventoryCycleProductsTable.cycleId, id as string),
      inArray(inventoryCycleProductsTable.status, [...COUNTED_STATUSES]),
    ));

  let exactMatch = 0;
  let surplus = 0;
  let shortage = 0;

  for (const r of productsWithCount) {
    const diff = r.cp.difference;
    if (diff === null) continue;
    if (Math.abs(diff) < 0.01) exactMatch++;
    else if (diff > 0) surplus++;
    else shortage++;
  }

  // Top 10 largest absolute differences
  const largestDiff = [...productsWithCount]
    .filter(r => r.cp.difference !== null && Math.abs(r.cp.difference) >= 0.01)
    .sort((a, b) => Math.abs(b.cp.difference ?? 0) - Math.abs(a.cp.difference ?? 0))
    .slice(0, 10)
    .map(r => ({
      code: r.product.code,
      productName: r.product.name,
      unit: r.product.unit,
      initialQuantity: r.cp.initialQuantity,
      physicalCount: r.cp.physicalCount,
      difference: r.cp.difference,
    }));

  const notCounted = stats.total - stats.counted - stats.verified - stats.consumptionAlert - stats.withoutMovement - stats.skipped;

  // ── Sessions (group inventory_records by date) ──
  // Los ciclos cerrados antes de vincular registros se ubican por fecha de creación.
  const sessionRows = await db.execute(sql`
    SELECT ir.record_date::text AS record_date,
      COUNT(DISTINCT ir.product_id) AS product_count,
      COUNT(*)::int AS record_count
    FROM inventory_records ir
    WHERE ir.cycle_id = ${cycle.id}
      OR (
        ir.cycle_id IS NULL
        AND ir.created_at >= (SELECT created_at FROM inventory_cycles WHERE id = ${cycle.id})
        AND ir.created_at <= COALESCE((SELECT closed_at FROM inventory_cycles WHERE id = ${cycle.id}), NOW())
        AND ir.product_id IN (SELECT product_id FROM inventory_cycle_products WHERE cycle_id = ${cycle.id})
      )
    GROUP BY ir.record_date
    ORDER BY ir.record_date DESC
  `);

  const sessions = (sessionRows.rows as {
    record_date: string;
    product_count: number;
    record_count: number;
  }[]).map(r => ({
    date: r.record_date,
    productCount: Number(r.product_count),
    recordCount: r.record_count,
  }));

  res.json({
    cycle,
    stats,
    differences: {
      exactMatch, surplus, shortage,
      notCounted,
      largestDifferences: largestDiff,
    },
    sessions,
  });
}));

// ── Delete cycle ────────────────────────────────────────────────────────────

router.delete("/:id", requireAuth, requireRole("admin"), asyncHandler(async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const [deleted] = await db.delete(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, id as string))
    .returning();

  if (!deleted) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }

  void writeAuditLog({
    userId: req.userId,
    action: "delete",
    resource: "inventory_cycle",
    resourceId: id as string,
    ipAddress: req.ip,
  });

  res.json({ message: "Ciclo eliminado" });
}));

export default router;
