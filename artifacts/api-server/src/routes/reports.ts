import { Router } from "express";
import * as XLSX from "xlsx";
import { db } from "@workspace/db";
import {
  productsTable, inventoryRecordsTable, immobilizedProductsTable,
  samplesTable, finalDispositionTable, eppMasterTable, eppDeliveriesTable, personnelTable, usersTable,
  inventoryCyclesTable, inventoryCycleProductsTable, inventoryBoxesTable,
} from "@workspace/db";
import { count, sql, and, gte, lte, eq, desc, asc, ilike, or, inArray } from "drizzle-orm";
import { requireAuth, requireRole } from "../lib/auth.js";
import { asyncHandler } from "../lib/async-handler.js";
import { productCategory } from "../lib/product-category.js";
import { balanceKey, groupCounts, loadLatestBalances, round3, type CountGroup } from "../lib/inventory-count.js";

import { z } from "zod/v4";

/**
 * Reportes
 * Reportes y exportaciones
 */

const router = Router();

function fmtDate(d: string | null | undefined): string {
  if (!d) return "";
  const parts = d.split("T")[0].split("-");
  if (parts.length !== 3) return d;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

const CYCLE_STATUS_LABELS: Record<string, string> = {
  pending: "Pendiente", assigned: "Asignado", counted: "Conteado", verified: "Verificado",
  consumption_alert: "Consumo posterior al conteo", without_movement: "Sin Movimiento", skipped: "Saltado",
};

/**
 * Columnas de cada pesaje. La diferencia es la del producto completo: comparar
 * una sola parte contra todo el saldo mostraría faltantes que no existen.
 */
function countColumns(record: typeof inventoryRecordsTable.$inferSelect, groups: Map<string, CountGroup>) {
  const group = groups.get(record.id);
  return {
    "Saldo Sistema": Number(record.previousBalance ?? 0),
    "Cantidad Física": record.physicalCount,
    "Partes del Conteo": group?.parts ?? null,
    "Total Contado": group?.total ?? null,
    "Diferencia del Producto": group?.difference ?? null,
    "Vigente": record.supersededAt ? "No (recontado)" : "Sí",
  };
}

/** Saldo del sistema contra el que se comparó el conteo. */
const balanceAtCount = (cp: { physicalCount: number | null; difference: number | null }) =>
  cp.physicalCount !== null && cp.difference !== null ? round3(cp.physicalCount - cp.difference) : null;

/** Convierte string ISO a Date object (o null si está vacío) */
function toDate(d: string | null | undefined): Date | null {
  if (!d) return null;
  const dt = new Date(d + "T00:00:00");
  return isNaN(dt.getTime()) ? null : dt;
}

/** Aplica formato dd/mm/yyyy a columnas de fecha en un worksheet */
function formatDateColumns(ws: XLSX.WorkSheet, headers: string[]) {
  const ref = ws["!ref"];
  if (!ref) return;
  const range = XLSX.utils.decode_range(ref);
  if (range.s.r !== 0) return; // primera fila debe ser header
  for (const header of headers) {
    let colIdx = -1;
    for (let C = range.s.c; C <= range.e.c; C++) {
      const cell = ws[XLSX.utils.encode_cell({ r: 0, c: C })];
      if (cell && cell.v === header) { colIdx = C; break; }
    }
    if (colIdx === -1) continue;
    for (let R = range.s.r + 1; R <= range.e.r; R++) {
      const addr = XLSX.utils.encode_cell({ r: R, c: colIdx });
      const cell = ws[addr];
      if (cell && cell.t === "n") {
        cell.z = "dd/mm/yyyy";
      }
    }
  }
}

function buildDateFilter(col: unknown, from?: string, to?: string) {
  const filters = [];
  if (from) filters.push(gte(col as Parameters<typeof gte>[0], from));
  if (to) filters.push(lte(col as Parameters<typeof lte>[0], to));
  return filters.length > 0 ? and(...filters) : undefined;
}

router.get("/summary", requireAuth, requireRole("admin", "supervisor", "quality", "operator", "readonly"), asyncHandler(async (_req, res) => {
  const [productCount] = await db.select({ total: count() }).from(productsTable);
  const [inventoryCount] = await db.select({ total: count() }).from(inventoryRecordsTable);
  const [immobilizedCount] = await db.select({ total: count() }).from(immobilizedProductsTable);
  const [sampleCount] = await db.select({ total: count() }).from(samplesTable);
  const [dispositionCount] = await db.select({ total: count() }).from(finalDispositionTable);
  const activeImmobilized = await db.select({ total: count() }).from(immobilizedProductsTable).where(eq(immobilizedProductsTable.status, "immobilized"));
  res.json({
    products: productCount?.total ?? 0,
    inventoryRecords: inventoryCount?.total ?? 0,
    immobilized: immobilizedCount?.total ?? 0,
    activeImmobilized: activeImmobilized[0]?.total ?? 0,
    samples: sampleCount?.total ?? 0,
    dispositions: dispositionCount?.total ?? 0,
  });
}));

router.get("/inventory", requireAuth, asyncHandler(async (req, res) => {
  const { from, to, product } = req.query as Record<string, string | undefined>;
  const dateFilter = buildDateFilter(inventoryRecordsTable.recordDate, from, to);
  const productFilter = product
    ? or(ilike(productsTable.code, `%${product}%`), ilike(productsTable.name, `%${product}%`))
    : undefined;
  const records = await db.select({
    productId: inventoryRecordsTable.productId,
    productCode: productsTable.code,
    productName: productsTable.name,
    unit: productsTable.unit,
    record: inventoryRecordsTable,
    recordDate: inventoryRecordsTable.recordDate,
    previousBalance: inventoryRecordsTable.previousBalance,
    physicalCount: inventoryRecordsTable.physicalCount,
    inputs: inventoryRecordsTable.inputs,
    outputs: inventoryRecordsTable.outputs,
    finalBalance: inventoryRecordsTable.finalBalance,
    notes: inventoryRecordsTable.notes,
    registeredByName: usersTable.name,
    registeredByEmail: usersTable.email,
  }).from(inventoryRecordsTable)
    .innerJoin(productsTable, sql`${inventoryRecordsTable.productId} = ${productsTable.id}`)
    .leftJoin(usersTable, sql`${inventoryRecordsTable.registeredBy} = ${usersTable.id}`)
    .where(and(dateFilter, productFilter))
    .orderBy(desc(inventoryRecordsTable.recordDate), productsTable.code);

  // Last consumption date per product
  const lcRows = await db.execute(sql`
    SELECT ir.product_id, MAX(ir.record_date) AS last_consumption_date
    FROM inventory_records ir
    GROUP BY ir.product_id
  `);
  const lcMap = new Map<string, string>();
  for (const row of lcRows.rows as { product_id: string; last_consumption_date: string | null }[]) {
    if (row.last_consumption_date) lcMap.set(row.product_id, row.last_consumption_date);
  }

  // Se calcula con todos los registros del producto: un filtro de fechas podría dejar partes fuera.
  const productIds = [...new Set(records.map(r => r.productId))];
  const groups = groupCounts(productIds.length > 0
    ? await db.select().from(inventoryRecordsTable).where(inArray(inventoryRecordsTable.productId, productIds)) : []);

  res.json(records.map(({ record, ...r }) => ({
    ...r,
    supersededAt: record.supersededAt,
    countTotal: groups.get(record.id)?.total ?? null,
    countParts: groups.get(record.id)?.parts ?? 0,
    countDifference: groups.get(record.id)?.difference ?? null,
    lastConsumptionDate: r.productId ? (lcMap.get(r.productId) ?? null) : null,
    operario: r.registeredByName ?? r.registeredByEmail ?? "",
  })));
}));

router.get("/immobilized", requireAuth, asyncHandler(async (req, res) => {
  const { from, to, status } = req.query as Record<string, string | undefined>;
  const dateFilter = buildDateFilter(immobilizedProductsTable.immobilizedDate, from, to);
  const statusFilter = status ? eq(immobilizedProductsTable.status, status) : undefined;
  const records = await db.select({
    id: immobilizedProductsTable.id,
    productId: immobilizedProductsTable.productId,
    productCode: productsTable.code,
    productName: productsTable.name,
    quantity: immobilizedProductsTable.quantity,
    reason: immobilizedProductsTable.reason,
    status: immobilizedProductsTable.status,
    immobilizedDate: immobilizedProductsTable.immobilizedDate,
    releasedAt: immobilizedProductsTable.releasedAt,
    notes: immobilizedProductsTable.notes,
    photos: immobilizedProductsTable.photos,
  }).from(immobilizedProductsTable)
    .leftJoin(productsTable, sql`${immobilizedProductsTable.productId} = ${productsTable.id}`)
    .where(and(dateFilter, statusFilter))
    .orderBy(desc(immobilizedProductsTable.immobilizedDate));

  res.json(records);
}));


router.get("/disposition", requireAuth, asyncHandler(async (req, res) => {
  const { from, to, status } = req.query as Record<string, string | undefined>;
  const dateFilter = buildDateFilter(finalDispositionTable.dispositionDate, from, to);
  const statusFilter = status ? eq(finalDispositionTable.status, status) : undefined;
  const records = await db.select({
    id: finalDispositionTable.id,
    productId: finalDispositionTable.productId,
    productCode: productsTable.code,
    productName: productsTable.name,
    productNameManual: finalDispositionTable.productNameManual,
    quantity: finalDispositionTable.quantity,
    unit: finalDispositionTable.unit,
    dispositionType: finalDispositionTable.dispositionType,
    dispositionDate: finalDispositionTable.dispositionDate,
    contractor: finalDispositionTable.contractor,
    manifestNumber: finalDispositionTable.manifestNumber,
    status: finalDispositionTable.status,
    cost: finalDispositionTable.cost,
    notes: finalDispositionTable.notes,
  }).from(finalDispositionTable)
    .leftJoin(productsTable, sql`${finalDispositionTable.productId} = ${productsTable.id}`)
    .where(and(dateFilter, statusFilter))
    .orderBy(desc(finalDispositionTable.dispositionDate));

  res.json(records.map(r => ({
    ...r,
    productDisplayName: r.productName ?? r.productNameManual ?? "—",
  })));
}));

router.get("/epp-deliveries", requireAuth, asyncHandler(async (req, res) => {
  const { from, to, personnelId } = req.query as Record<string, string | undefined>;
  const dateFilter = buildDateFilter(eppDeliveriesTable.deliveryDate, from, to);
  const personnelFilter = personnelId ? eq(eppDeliveriesTable.personnelId, personnelId) : undefined;
  const records = await db.select({
    id: eppDeliveriesTable.id,
    eppId: eppDeliveriesTable.eppId,
    eppCode: eppMasterTable.code,
    eppName: eppMasterTable.name,
    eppCategory: eppMasterTable.category,
    replacementPeriodDays: eppMasterTable.replacementPeriodDays,
    personnelId: eppDeliveriesTable.personnelId,
    personnelName: personnelTable.name,
    personnelDepartment: personnelTable.department,
    deliveryDate: eppDeliveriesTable.deliveryDate,
    quantity: eppDeliveriesTable.quantity,
    condition: eppDeliveriesTable.condition,
    notes: eppDeliveriesTable.notes,
  }).from(eppDeliveriesTable)
    .leftJoin(eppMasterTable, sql`${eppDeliveriesTable.eppId} = ${eppMasterTable.id}`)
    .leftJoin(personnelTable, sql`${eppDeliveriesTable.personnelId} = ${personnelTable.id}`)
    .where(and(dateFilter, personnelFilter))
    .orderBy(desc(eppDeliveriesTable.deliveryDate));

  const filtered = records;

  const today = new Date();
  const withAlerts = filtered.map(r => {
    let nextReplacementDate: string | null = null;
    let daysUntilReplacement: number | null = null;
    let alertLevel: "ok" | "soon" | "due" | "overdue" = "ok";
    if (r.replacementPeriodDays && r.deliveryDate) {
      const delivery = new Date(r.deliveryDate);
      const next = new Date(delivery);
      next.setDate(next.getDate() + r.replacementPeriodDays);
      nextReplacementDate = next.toISOString().slice(0, 10);
      daysUntilReplacement = Math.ceil((next.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
      if (daysUntilReplacement < 0) alertLevel = "overdue";
      else if (daysUntilReplacement <= 15) alertLevel = "due";
      else if (daysUntilReplacement <= 30) alertLevel = "soon";
    }
    return { ...r, nextReplacementDate, daysUntilReplacement, alertLevel };
  });
  res.json(withAlerts);
}));

router.get("/epp-alerts", requireAuth, requireRole("admin", "supervisor", "quality"), asyncHandler(async (_req, res) => {
  const records = await db.select({
    id: eppDeliveriesTable.id,
    eppId: eppDeliveriesTable.eppId,
    eppCode: eppMasterTable.code,
    eppName: eppMasterTable.name,
    replacementPeriodDays: eppMasterTable.replacementPeriodDays,
    personnelId: eppDeliveriesTable.personnelId,
    personnelName: personnelTable.name,
    deliveryDate: eppDeliveriesTable.deliveryDate,
  }).from(eppDeliveriesTable)
    .leftJoin(eppMasterTable, sql`${eppDeliveriesTable.eppId} = ${eppMasterTable.id}`)
    .leftJoin(personnelTable, sql`${eppDeliveriesTable.personnelId} = ${personnelTable.id}`)
    .orderBy(desc(eppDeliveriesTable.deliveryDate));

  const today = new Date();
  const alerts = records
    .filter(r => r.replacementPeriodDays && r.deliveryDate)
    .map(r => {
      const delivery = new Date(r.deliveryDate!);
      const next = new Date(delivery);
      next.setDate(next.getDate() + r.replacementPeriodDays!);
      const daysUntil = Math.ceil((next.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
      let alertLevel: "soon" | "due" | "overdue" = "soon";
      if (daysUntil < 0) alertLevel = "overdue";
      else if (daysUntil <= 15) alertLevel = "due";
      return {
        ...r,
        nextReplacementDate: next.toISOString().slice(0, 10),
        daysUntilReplacement: daysUntil,
        alertLevel,
      };
    })
    .filter(r => r.daysUntilReplacement <= 30)
    .sort((a, b) => a.daysUntilReplacement - b.daysUntilReplacement);

  res.json(alerts);
}));

router.get("/export/:type", requireAuth, requireRole("admin", "supervisor", "quality"), asyncHandler(async (req, res) => {
  const { type } = req.params;
  const { from, to, status, personnelId } = req.query as Record<string, string | undefined>;

  const buildUrl = (path: string, params: Record<string, string | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
    return `${path}?${q.toString()}`;
  };

  let data: unknown[] = [];
  let sheetName = "Reporte";

  if (type === "inventory") {
    const records = await db.select({
      record: inventoryRecordsTable,
      productId: inventoryRecordsTable.productId,
      productCode: productsTable.code,
      productName: productsTable.name,
      recordDate: inventoryRecordsTable.recordDate,
      previousBalance: inventoryRecordsTable.previousBalance,
      physicalCount: inventoryRecordsTable.physicalCount,
      inputs: inventoryRecordsTable.inputs,
      outputs: inventoryRecordsTable.outputs,
      finalBalance: inventoryRecordsTable.finalBalance,
      registeredBy: inventoryRecordsTable.registeredBy,
      registeredByName: usersTable.name,
      registeredByEmail: usersTable.email,
    }).from(inventoryRecordsTable)
      .innerJoin(productsTable, sql`${inventoryRecordsTable.productId} = ${productsTable.id}`)
      .leftJoin(usersTable, sql`${inventoryRecordsTable.registeredBy} = ${usersTable.id}`)
      .orderBy(desc(inventoryRecordsTable.recordDate));

    // Last consumption date per product (most recent inventory record date)
    const lcRows = await db.execute(sql`
      SELECT ir.product_id, MAX(ir.record_date) AS last_consumption_date
      FROM inventory_records ir
      GROUP BY ir.product_id
    `);
    const lcMapRep = new Map<string, string>();
    for (const row of lcRows.rows as { product_id: string; last_consumption_date: string | null }[]) {
      if (row.last_consumption_date) lcMapRep.set(row.product_id, row.last_consumption_date);
    }
    const exportGroups = groupCounts(records.map(r => r.record));
    data = records.map(r => {
      const diferencia = exportGroups.get(r.record.id)?.difference ?? null;
      const operario = r.registeredByName ?? r.registeredByEmail ?? r.registeredBy ?? "";
      let estado = "";
      if (r.record.supersededAt) estado = "Recontado";
      else if (diferencia != null) {
        if (Math.abs(diferencia) < 0.01) estado = "Cuadrado";
        else if (diferencia > 0) estado = "Sobrante";
        else estado = "Faltante";
      }
      return {
        "Código": r.productCode,
        "Producto": r.productName,
        "Fecha": fmtDate(r.recordDate),
        ...countColumns(r.record, exportGroups),
        "Estado": estado,
        "Últ. Consumo": r.productId ? fmtDate(lcMapRep.get(r.productId)) : "",
        "Operario": operario,
      };
    });
    sheetName = "Inventario";
  } else if (type === "immobilized") {
    const records = await db.select({
      productCode: productsTable.code, productName: productsTable.name,
      quantity: immobilizedProductsTable.quantity, reason: immobilizedProductsTable.reason,
      status: immobilizedProductsTable.status, immobilizedDate: immobilizedProductsTable.immobilizedDate,
      photos: immobilizedProductsTable.photos,
    }).from(immobilizedProductsTable)
      .leftJoin(productsTable, sql`${immobilizedProductsTable.productId} = ${productsTable.id}`)
      .orderBy(desc(immobilizedProductsTable.immobilizedDate));
    data = records.map(r => {
      const photos = (r.photos as string[] | null) ?? [];
      return {
        "Código": r.productCode, "Producto": r.productName, "Cantidad": r.quantity,
        "Motivo": r.reason, "Estado": r.status, "Fecha Inmovilización": fmtDate(r.immobilizedDate),
        "Foto 1": photos[0] ?? "", "Foto 2": photos[1] ?? "",
        "Foto 3": photos[2] ?? "", "Foto 4": photos[3] ?? "", "Foto 5": photos[4] ?? "",
      };
    });
    sheetName = "Inmovilizados";
  } else if (type === "samples") {
    const records = await db.select().from(samplesTable).orderBy(desc(samplesTable.sampleDate));
    data = records.map(r => {
      const photos = (r.photos as string[] | null) ?? [];
      return {
        "Código Muestra": r.sampleCode, "Producto": r.productName ?? r.productId,
        "Proveedor": r.supplier, "Cantidad": r.quantity, "Unidad": r.unit,
        "Fecha": fmtDate(r.sampleDate), "Propósito": r.purpose, "Estado": r.status,
        "Lab. Referencia": r.labReference, "Resultado": r.result,
        "Foto 1": photos[0] ?? "", "Foto 2": photos[1] ?? "",
        "Foto 3": photos[2] ?? "", "Foto 4": photos[3] ?? "", "Foto 5": photos[4] ?? "",
      };
    });
    sheetName = "Muestras";
  } else if (type === "disposition") {
    const records = await db.select({
      productName: productsTable.name, productNameManual: finalDispositionTable.productNameManual,
      quantity: finalDispositionTable.quantity, unit: finalDispositionTable.unit,
      dispositionType: finalDispositionTable.dispositionType,
      dispositionDate: finalDispositionTable.dispositionDate,
      contractor: finalDispositionTable.contractor, manifestNumber: finalDispositionTable.manifestNumber,
      status: finalDispositionTable.status, cost: finalDispositionTable.cost,
      photos: finalDispositionTable.photos,
    }).from(finalDispositionTable)
      .leftJoin(productsTable, sql`${finalDispositionTable.productId} = ${productsTable.id}`)
      .orderBy(desc(finalDispositionTable.dispositionDate));
    data = records.map(r => {
      const photos = (r.photos as string[] | null) ?? [];
      return {
        "Producto": r.productName ?? r.productNameManual, "Cantidad": r.quantity, "Unidad": r.unit,
        "Tipo Disposición": r.dispositionType, "Fecha": fmtDate(r.dispositionDate),
        "Empresa": r.contractor, "Manifiesto": r.manifestNumber,
        "Estado": r.status, "Costo": r.cost,
        "Foto 1": photos[0] ?? "", "Foto 2": photos[1] ?? "",
        "Foto 3": photos[2] ?? "", "Foto 4": photos[3] ?? "", "Foto 5": photos[4] ?? "",
      };
    });
    sheetName = "Disposición Final";
  } else if (type === "epp") {
    const records = await db.select({
      eppCode: eppMasterTable.code, eppName: eppMasterTable.name,
      personnelName: personnelTable.name, deliveryDate: eppDeliveriesTable.deliveryDate,
      quantity: eppDeliveriesTable.quantity, condition: eppDeliveriesTable.condition,
      replacementPeriodDays: eppMasterTable.replacementPeriodDays,
    }).from(eppDeliveriesTable)
      .leftJoin(eppMasterTable, sql`${eppDeliveriesTable.eppId} = ${eppMasterTable.id}`)
      .leftJoin(personnelTable, sql`${eppDeliveriesTable.personnelId} = ${personnelTable.id}`)
      .orderBy(desc(eppDeliveriesTable.deliveryDate));
    const today2 = new Date();
    data = records.map(r => {
      let nextReplacement = "";
      if (r.replacementPeriodDays && r.deliveryDate) {
        const d = new Date(r.deliveryDate);
        d.setDate(d.getDate() + r.replacementPeriodDays);
        nextReplacement = d.toISOString().slice(0, 10);
      }
      return {
        "Código EPP": r.eppCode, "Nombre EPP": r.eppName, "Operario": r.personnelName,
        "Fecha Entrega": fmtDate(r.deliveryDate), "Cantidad": r.quantity, "Condición": r.condition,
        "Período Reposición (días)": r.replacementPeriodDays, "Próxima Reposición": fmtDate(nextReplacement),
      };
    });
    sheetName = "Entregas EPP";
  } else if (type === "inventory-cycle-progress") {
    const cycleId = req.query.cycleId as string;
    if (!cycleId) { res.status(400).json({ error: "cycleId es requerido" }); return; }

    const [cycleInfo] = await db.select({
      name: inventoryCyclesTable.name,
      warehouse: inventoryCyclesTable.warehouse,
      startDate: inventoryCyclesTable.startDate,
      status: inventoryCyclesTable.status,
    })
      .from(inventoryCyclesTable)
      .where(eq(inventoryCyclesTable.id, cycleId))
      .limit(1);

    if (!cycleInfo) { res.status(404).json({ error: "Ciclo no encontrado" }); return; }

    // ── Query 1: Productos del ciclo con diferencias ─────────────────────
    const cycleProducts = await db.select({
      cp: inventoryCycleProductsTable,
      product: productsTable,
    })
      .from(inventoryCycleProductsTable)
      .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
      .where(eq(inventoryCycleProductsTable.cycleId, cycleId))
      .orderBy(productsTable.code);

    const productIds = cycleProducts.map(r => r.product.id);
    const warehouse = cycleInfo.warehouse;

    // ── Query 2: Detalle de tomas (todos los registros de inventario de estos productos) ──
    const inventoryRecords = productIds.length > 0 ? await db.select({
      record: inventoryRecordsTable,
      product: productsTable,
    })
      .from(inventoryRecordsTable)
      .innerJoin(productsTable, eq(inventoryRecordsTable.productId, productsTable.id))
      .where(and(
        inArray(inventoryRecordsTable.productId, productIds),
        eq(productsTable.warehouse, warehouse)
      ))
      .orderBy(productsTable.code, asc(inventoryRecordsTable.recordDate))
      : [];

    // ── Sheet 1: Diferencias ─────────────────────────────────────────────
    // En el ciclo abierto importa el último saldo cargado, igual que en pantalla.
    // En uno cerrado, el de hoy no tiene relación: queda el saldo con que empezó.
    const balances = cycleInfo.status === "active" ? await loadLatestBalances(db, warehouse) : null;
    const dataDiff = cycleProducts.map(r => {
      const diff = r.cp.difference;
      const balance = balances?.get(balanceKey(r.product.type, r.product.code));
      return {
        "Código": r.product.code,
        "Producto": r.product.name,
        "Categoría": productCategory(r.product),
        "UM": r.product.unit,
        ...(balances ? { "Saldo NOW": balance?.quantity ?? null } : { "Saldo Inicial": r.cp.initialQuantity }),
        "Saldo al Contar": balanceAtCount(r.cp),       // number | null
        "Conteo Físico": r.cp.physicalCount,           // number | null
        "Diferencia": diff,                              // number | null
        "Estado": CYCLE_STATUS_LABELS[r.cp.status] ?? r.cp.status,
        "Últ. Consumo": toDate(balances ? balance?.ultimoConsumo : r.cp.finalUltimoConsumo ?? r.cp.initialUltimoConsumo),
        "Fecha de Conteo": toDate(r.cp.countedDate),
        ...(balances ? { "Fecha del Saldo": toDate(balance?.balanceDate) } : {}),
        "Notas / Observaciones": r.cp.notes ?? "",
      };
    });

    const allInventoryRecords = await db.select({
      record: inventoryRecordsTable,
      product: productsTable,
    })
      .from(inventoryRecordsTable)
      .innerJoin(productsTable, eq(inventoryRecordsTable.productId, productsTable.id))
      .where(eq(productsTable.warehouse, warehouse))
      .orderBy(productsTable.code, asc(inventoryRecordsTable.recordDate));
    const recordGroups = groupCounts(allInventoryRecords.map(r => r.record));

    // ── Sheet 2: Detalle de tomas ────────────────────────────────────────
    const dataDetail = inventoryRecords.map(r => {
      return {
        "Código": r.product.code,
        "Producto": r.product.name,
        "Categoría": productCategory(r.product),
        "UM": r.product.unit,
        "Fecha": toDate(r.record.recordDate),            // Date | null
        "Almacén": r.record.warehouse,
        ...countColumns(r.record, recordGroups),
        "Ubicación": r.record.location ?? "",
        "Observaciones": r.record.notes ?? "",
      };
    });

    // ── Sheet 3: Movimiento general (todos los inventarios del almacén) ──
    const dataGeneral = allInventoryRecords.map(r => {
      return {
        "Código": r.product.code,
        "Producto": r.product.name,
        "Categoría": productCategory(r.product),
        "UM": r.product.unit,
        "Fecha": toDate(r.record.recordDate),            // Date | null
        "Almacén": r.record.warehouse,
        ...countColumns(r.record, recordGroups),
        "Ubicación": r.record.location ?? "",
        "Responsable": r.record.responsible ?? "",
        "Observaciones": r.record.notes ?? "",
      };
    });

    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.json_to_sheet(dataDiff.length > 0 ? dataDiff : [{}]);
    formatDateColumns(ws1, ["Últ. Consumo", "Fecha de Conteo", "Fecha del Saldo"]);
    XLSX.utils.book_append_sheet(wb, ws1, "Diferencias");
    const ws2 = XLSX.utils.json_to_sheet(dataDetail.length > 0 ? dataDetail : [{}]);
    formatDateColumns(ws2, ["Fecha"]);
    XLSX.utils.book_append_sheet(wb, ws2, "Detalle de Tomas");
    const ws3 = XLSX.utils.json_to_sheet(dataGeneral.length > 0 ? dataGeneral : [{}]);
    formatDateColumns(ws3, ["Fecha"]);
    XLSX.utils.book_append_sheet(wb, ws3, "Movimiento General");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const filename = `inventario_${cycleInfo.name.replace(/[^a-zA-Z0-9]/g, "_")}_${cycleInfo.warehouse}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buf);
    return;
  } else {
    res.status(400).json({ error: "Tipo de reporte no válido" });
    return;
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(data.length > 0 ? data : [{}]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="reporte_${type}.xlsx"`);
  res.send(buf);
}));

// ── Exportación consolidada multi-ciclo ────────────────────────────────────

const consolidatedCyclesSchema = z.object({
  cycleIds: z.array(z.string().min(1)).min(1),
});

router.post("/export/consolidated-cycles", requireAuth, requireRole("admin", "supervisor", "quality"), asyncHandler(async (req, res) => {
  const parsed = consolidatedCyclesSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Se requiere un array de IDs de ciclos (cycleIds)" });
    return;
  }

  const { cycleIds } = parsed.data;

  // ── Obtener info de los ciclos ──
  const cycles = await db.select()
    .from(inventoryCyclesTable)
    .where(inArray(inventoryCyclesTable.id, cycleIds))
    .orderBy(desc(inventoryCyclesTable.createdAt));

  if (cycles.length === 0) {
    res.status(404).json({ error: "No se encontraron ciclos" });
    return;
  }

  const warehouse = cycles[0].warehouse;
  const allProductIds = new Set<string>();

  // ── Obtener todos los cycle_products de estos ciclos ──
  const allCycleProducts = await db.select({
    cp: inventoryCycleProductsTable,
    product: productsTable,
    cycleName: inventoryCyclesTable.name,
  })
    .from(inventoryCycleProductsTable)
    .innerJoin(productsTable, eq(inventoryCycleProductsTable.productId, productsTable.id))
    .innerJoin(inventoryCyclesTable, eq(inventoryCycleProductsTable.cycleId, inventoryCyclesTable.id))
    .where(inArray(inventoryCycleProductsTable.cycleId, cycleIds))
    .orderBy(productsTable.code);

  for (const r of allCycleProducts) {
    allProductIds.add(r.product.id);
  }

  const productIdArray = Array.from(allProductIds);

  // ── Obtener inventory_records de estos productos ──
  const allRecords = productIdArray.length > 0 ? await db.select({
    record: inventoryRecordsTable,
    product: productsTable,
  })
    .from(inventoryRecordsTable)
    .innerJoin(productsTable, eq(inventoryRecordsTable.productId, productsTable.id))
    .where(and(
      inArray(inventoryRecordsTable.productId, productIdArray),
      eq(productsTable.warehouse, warehouse)
    ))
    .orderBy(productsTable.code, asc(inventoryRecordsTable.recordDate))
    : [];

  const allRecordIds = allRecords.map(r => r.record.id); const allBoxes = allRecordIds.length > 0 ? await db.select().from(inventoryBoxesTable) .where(inArray(inventoryBoxesTable.inventoryRecordId, allRecordIds)) .orderBy(inventoryBoxesTable.inventoryRecordId, inventoryBoxesTable.boxNumber) : []; const boxesByRecordId = new Map(); for (const box of allBoxes) { if (!boxesByRecordId.has(box.inventoryRecordId)) boxesByRecordId.set(box.inventoryRecordId, []); boxesByRecordId.get(box.inventoryRecordId).push(box); }

  // ── Sheet 1: Resumen Consolidado ──
  // UNA fila por producto — datos consolidados de TODOS los ciclos seleccionados
  // Saldo Inicial = del primer ciclo (el más antiguo)
  // Conteo Físico = del ciclo seleccionado más reciente en que se contó (suma de sus partes)
  // Diferencia = ConteoFísico - Saldo al Contar
  // Incluye Últ. Consumo (de balance_records), Días sin Mov., Meses sin Mov.

  function calcDaysSince(dateStr: string | null | undefined): number | null {
    if (!dateStr) return null;
    const d = new Date(dateStr + "T00:00:00");
    if (isNaN(d.getTime())) return null;
    return Math.floor((Date.now() - d.getTime()) / 86400000);
  }

  // ── Conteo vigente: el del ciclo más reciente en que se contó el producto ──
  // `physicalCount` ya suma todas las partes pesadas en ese ciclo.
  const latestCountMap = new Map<string, (typeof allCycleProducts)[number]["cp"]>();
  const latestCpMap = new Map<string, (typeof allCycleProducts)[number]["cp"]>();
  for (const cycle of cycles) { // del más reciente al más antiguo
    for (const { cp } of allCycleProducts) {
      if (cp.cycleId !== cycle.id) continue;
      if (!latestCpMap.has(cp.productId)) latestCpMap.set(cp.productId, cp);
      if (cp.physicalCount !== null && !latestCountMap.has(cp.productId)) latestCountMap.set(cp.productId, cp);
    }
  }

  // ── Obtener el ÚLTIMO ultimo_consumo de balance_records para cada producto ──
  const latestBalances = productIdArray.length > 0 ? await db.execute(sql`
    SELECT DISTINCT ON (br.type, br.code)
      br.type, br.code, br.ultimo_consumo
    FROM balance_records br
    WHERE br.warehouse = ${warehouse}
      AND br.ultimo_consumo IS NOT NULL
      AND br.ultimo_consumo > '2013-01-01'
    ORDER BY br.type, br.code, br.balance_date DESC, br.created_at DESC
  `) : { rows: [] };

  const latestBalanceUltimoConsumo = new Map<string, string>();
  for (const row of (latestBalances.rows as { type: string | null; code: string; ultimo_consumo: string }[])) {
    const key = `${row.type ?? ""}::${row.code}`;
    if (!latestBalanceUltimoConsumo.has(key)) {
      latestBalanceUltimoConsumo.set(key, row.ultimo_consumo);
    }
  }

  // ── Primera initialQuantity por producto (del ciclo más antiguo donde aparezca) ──
  // cycles está ordenado DESC, el más antiguo es el último
  const oldestCycle = cycles[cycles.length - 1];
  const oldestCycleProductIds = new Set(
    allCycleProducts
      .filter(r => r.cp.cycleId === oldestCycle?.id && r.cp.initialQuantity !== null)
      .map(r => r.product.id)
  );

  const firstInitialQtyMap = new Map<string, number>();
  for (const r of allCycleProducts) {
    if (r.cp.initialQuantity !== null && !firstInitialQtyMap.has(r.product.id)) {
      firstInitialQtyMap.set(r.product.id, r.cp.initialQuantity);
    }
  }
  // Forzar el del ciclo más antiguo si existe
  for (const r of allCycleProducts) {
    if (r.cp.cycleId === oldestCycle?.id && r.cp.initialQuantity !== null) {
      firstInitialQtyMap.set(r.product.id, r.cp.initialQuantity);
    }
  }

  // ── Construir el consolidado ──
  // Mapa de producto.id → datos básicos (code, name, unit, productName)
  const productInfoMap = new Map<string, { code: string; type: string | null; productName: string; category: string; unit: string }>();
  for (const r of allCycleProducts) {
    if (!productInfoMap.has(r.product.id)) {
      productInfoMap.set(r.product.id, {
        code: r.product.code,
        type: r.product.type,
        productName: r.product.name,
        category: productCategory(r.product),
        unit: r.product.unit,
      });
    }
  }

  const dataConsolidated = Array.from(productInfoMap.entries()).map(([productId, info]) => {
    const firstInitialQty = firstInitialQtyMap.get(productId) ?? null;
    const lastCount = latestCountMap.get(productId);
    const ultimoConsumo = latestBalanceUltimoConsumo.get(`${info.type ?? ""}::${info.code}`) ?? null;
    const daysSince = calcDaysSince(ultimoConsumo);
    const monthsSince = daysSince !== null ? Math.floor(daysSince / 30.44) : null;
    const status = (lastCount ?? latestCpMap.get(productId))?.status ?? "pending";
    const cycleCount = allCycleProducts.filter(r => r.product.id === productId).length;

    return {
      "Código": info.code,
      "Producto": info.productName,
      "Categoría": info.category,
      "UM": info.unit,
      "Ciclos": cycleCount,
      "Saldo Inicial": firstInitialQty,                 // number | null
      "Saldo al Contar": lastCount ? balanceAtCount(lastCount) : null, // number | null
      "Conteo Físico": lastCount?.physicalCount ?? null, // number | null
      "Diferencia": lastCount?.difference ?? null,       // number | null
      "Estado": CYCLE_STATUS_LABELS[status] ?? status,
      "Últ. Consumo": toDate(ultimoConsumo),            // Date | null
      "Días sin Mov.": daysSince,                        // number | null
      "Meses sin Mov.": monthsSince,                     // number | null
    };
  });

  // ── Sheet 2: Diferencias por Ciclo ──
  const dataDiffByCycle = allCycleProducts.map(r => {
    const diff = r.cp.difference;
    const ultimoConsumo = r.cp.initialUltimoConsumo;
    const daysSince = calcDaysSince(ultimoConsumo);
    return {
      "Ciclo": r.cycleName,
      "Código": r.product.code,
      "Producto": r.product.name,
      "Categoría": productCategory(r.product),
      "UM": r.product.unit,
      "Saldo Inicial": r.cp.initialQuantity,          // number | null
      "Saldo al Contar": balanceAtCount(r.cp),         // number | null
      "Conteo Físico": r.cp.physicalCount,            // number | null
      "Diferencia": diff,                               // number | null
      "Estado": CYCLE_STATUS_LABELS[r.cp.status] ?? r.cp.status,
      "Últ. Consumo": toDate(ultimoConsumo),               // Date | null
      "Días sin Mov.": daysSince,                      // number | null
    };
  });

  // ── Sheet 3: Detalle de Tomas ──
  const detailGroups = groupCounts(allRecords.map(r => r.record));
  const dataDetail = allRecords.map(r => {
    return {
      "Código": r.product.code,
      "Producto": r.product.name,
      "Categoría": productCategory(r.product),
      "UM": r.product.unit,
      "Fecha": toDate(r.record.recordDate),            // Date | null
      "Almacén": r.record.warehouse,
      ...countColumns(r.record, detailGroups),
      "Peso Bruto": (() => { const boxes = boxesByRecordId.get(r.record.id) || []; const total = boxes.reduce((s: number, b: {weight?: string; tare?: string}) => s + (Number(b.weight) || 0), 0); return total > 0 ? total : null; })(),
      "Tara": (() => { const boxes = boxesByRecordId.get(r.record.id) || []; const total = boxes.reduce((s: number, b: {weight?: string; tare?: string}) => s + (Number(b.tare) || 0), 0); return total > 0 ? total : null; })(),
      "Peso Neto": (() => { const boxes = boxesByRecordId.get(r.record.id) || []; const gross = boxes.reduce((s: number, b: {weight?: string; tare?: string}) => s + (Number(b.weight) || 0), 0); const tare = boxes.reduce((s: number, b: {weight?: string; tare?: string}) => s + (Number(b.tare) || 0), 0); return (gross - tare) > 0 ? Math.round((gross - tare) * 1000) / 1000 : null; })(),
      "Falta Etiqueta": r.record.missingLabel ? "Sí" : "No",
      "Ubicación": r.record.location ?? "",
      "Observaciones": r.record.notes ?? "",
    };
  });

  // ── Sheet 4: Sesiones ──
  const dataSessions = cycles.map(c => {
    const countOf = (...statuses: string[]) => allCycleProducts
      .filter(r => r.cp.cycleId === c.id && statuses.includes(r.cp.status)).length;
    return {
      "Ciclo": c.name,
      "Almacén": c.warehouse,
      "Inicio": toDate(c.startDate),
      "Fin": toDate(c.endDate),
      "Total Productos": c.totalProducts,
      "Conteados": c.countedProducts,
      "Sin Movimiento": c.withoutMovement,
      "Consumo posterior": countOf("consumption_alert"),
      "Omitidos": countOf("skipped"),
      "Pendientes": countOf("pending", "assigned"),
    };
  });

  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.json_to_sheet(dataConsolidated.length > 0 ? dataConsolidated : [{}]);
  formatDateColumns(ws1, ["Últ. Consumo"]);
  XLSX.utils.book_append_sheet(wb, ws1, "Resumen Consolidado");
  const ws2 = XLSX.utils.json_to_sheet(dataDiffByCycle.length > 0 ? dataDiffByCycle : [{}]);
  formatDateColumns(ws2, ["Últ. Consumo"]);
  XLSX.utils.book_append_sheet(wb, ws2, "Diferencias por Ciclo");
  const ws3 = XLSX.utils.json_to_sheet(dataDetail.length > 0 ? dataDetail : [{}]);
  formatDateColumns(ws3, ["Fecha"]);
  XLSX.utils.book_append_sheet(wb, ws3, "Detalle de Tomas");
  const ws4 = XLSX.utils.json_to_sheet(dataSessions.length > 0 ? dataSessions : [{}]);
  formatDateColumns(ws4, ["Inicio", "Fin"]);
  XLSX.utils.book_append_sheet(wb, ws4, "Sesiones");

  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const suffix = cycles.length === 1 ? cycles[0].name : `${cycles.length}_ciclos`;
  const filename = `inventario_consolidado_${suffix.replace(/[^a-zA-Z0-9]/g, "_")}_${warehouse}.xlsx`;

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(buf);
}));

export default router;
