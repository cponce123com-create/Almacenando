import { Router } from "express";
import { db } from "@workspace/db";
import { balanceSyncRunsTable, inventoryCyclesTable } from "@workspace/db";
import { and, desc, eq, like, sql } from "drizzle-orm";
import { requireAuth } from "../lib/auth.js";
import { asyncHandler } from "../lib/async-handler.js";
import { currentCountsSql } from "../lib/inventory-count.js";

const router = Router();

router.get("/summary", requireAuth, asyncHandler(async (req, res) => {
  const warehouse = typeof req.query.warehouse === "string" ? req.query.warehouse : "Q1";
  const [run] = await db.select({ id: balanceSyncRunsTable.id, extractedAt: balanceSyncRunsTable.extractedAt, payload: balanceSyncRunsTable.payload })
    .from(balanceSyncRunsTable)
    .where(and(like(balanceSyncRunsTable.id, "availability-%"), eq(balanceSyncRunsTable.status, "completed")))
    .orderBy(desc(balanceSyncRunsTable.requestedAt)).limit(1);
  const [cycle] = await db.select({ id: inventoryCyclesTable.id, name: inventoryCyclesTable.name, warehouse: inventoryCyclesTable.warehouse })
    .from(inventoryCyclesTable)
    .where(and(eq(inventoryCyclesTable.status, "active"), eq(inventoryCyclesTable.warehouse, warehouse)))
    .orderBy(desc(inventoryCyclesTable.createdAt)).limit(1);

  const cycleAlerts = cycle ? await db.execute(sql`
    SELECT cp.product_id AS "productId", p.code, p.name, cp.status, cp.counted_date AS "countedDate",
      cp.physical_count AS "physicalCount", cp.physical_count - cp.difference AS "systemBalance", cp.difference
    FROM inventory_cycle_products cp
    JOIN products p ON p.id = cp.product_id
    WHERE cp.cycle_id = ${cycle.id} AND cp.status = 'consumption_alert'
    ORDER BY cp.priority DESC, p.code
    LIMIT 50
  `) : { rows: [] };
  const cycleStats = cycle ? await db.execute(sql`
    SELECT status, COUNT(*)::int AS total
    FROM inventory_cycle_products WHERE cycle_id = ${cycle.id}
    GROUP BY status
  `) : { rows: [] };

  const incidents = await db.execute(sql`
    WITH latest AS (
      SELECT ir.id, ir.warehouse, ir.record_date, ir.location, ir.missing_label, ir.product_id,
        current_count.previous_balance, current_count.physical_count
      FROM (${currentCountsSql}) current_count
      JOIN inventory_records ir ON ir.id = current_count.record_id
      WHERE ir.warehouse = ${warehouse}
    )
    SELECT ir.id, ir.warehouse, ir.record_date AS "recordDate", ir.physical_count AS "physicalCount",
      ir.previous_balance AS "systemBalance", ir.missing_label AS "missingLabel", ir.location,
      p.id AS "productId", p.code, p.name, p.unit,
      (ir.physical_count IS NOT NULL AND ABS(ir.physical_count - ir.previous_balance) >= 0.01) AS "hasDifference",
      COALESCE(boxes.lots, '') AS lots,
      CASE WHEN COALESCE(ir.missing_label, false) THEN 'missing_label' ELSE 'count_difference' END AS kind
    FROM latest ir
    JOIN products p ON p.id = ir.product_id
    LEFT JOIN LATERAL (
      SELECT string_agg(DISTINCT NULLIF(b.lot, ''), ', ' ORDER BY NULLIF(b.lot, '')) AS lots
      FROM inventory_boxes b WHERE b.inventory_record_id = ir.id
    ) boxes ON true
    WHERE (COALESCE(ir.missing_label, false)
        OR (ir.physical_count IS NOT NULL AND ABS(ir.physical_count - ir.previous_balance) >= 0.01))
    ORDER BY ir.record_date DESC, p.code
    LIMIT 50
  `);

  const incidentTotals = await db.execute(sql`
    WITH latest AS (
      SELECT ir.id, ir.warehouse, ir.record_date, ir.location, ir.missing_label, ir.product_id,
        current_count.previous_balance, current_count.physical_count
      FROM (${currentCountsSql}) current_count
      JOIN inventory_records ir ON ir.id = current_count.record_id
      WHERE ir.warehouse = ${warehouse}
    )
    SELECT COUNT(*) FILTER (WHERE COALESCE(missing_label, false)
      OR (physical_count IS NOT NULL AND ABS(physical_count - previous_balance) >= 0.01))::int AS incidents,
      COUNT(*) FILTER (WHERE COALESCE(missing_label, false))::int AS "labelIssues",
      COUNT(*) FILTER (WHERE physical_count IS NOT NULL AND ABS(physical_count - previous_balance) >= 0.01)::int AS "countDifferences"
    FROM latest
  `);
  const totals = incidentTotals.rows[0] as { incidents: number; labelIssues: number; countDifferences: number } | undefined;

  const payload = run?.payload as { rows?: unknown[]; config?: unknown } | null;
  const availabilityRows = (payload?.rows ?? []) as Array<Record<string, unknown>>;
  const allPurchaseCandidates = (warehouse === "Q1" ? availabilityRows : []).map(row => {
    const availability = Number(row.availability ?? 0) || 0;
    const consumptionTwoDays = Number(row.consumptionTwoDays ?? 0) || 0;
    const dailyConsumption = Math.max(0, consumptionTwoDays / 2);
    const recommendation = Math.max(0, dailyConsumption * 7 - availability);
    return { code: String(row.code ?? ""), description: String(row.description ?? ""), unit: String(row.unit ?? ""), availability, dailyConsumption, recommendation };
  }).sort((a, b) => a.availability - b.availability);
  const purchaseCandidates = allPurchaseCandidates;

  res.json({
    warehouse,
    updatedAt: run?.extractedAt ?? null,
    purchaseCandidates,
    activeCycle: cycle ?? null,
    cycleAlerts: cycleAlerts.rows,
    incidents: incidents.rows,
    counts: {
      purchaseCandidates: allPurchaseCandidates.filter(row => row.recommendation > 0).length,
      pendingCounts: Number((cycleStats.rows as Array<{ status: string; total: number }>).find(row => row.status === "pending")?.total ?? 0),
      cycleAlerts: Number((cycleStats.rows as Array<{ status: string; total: number }>).find(row => row.status === "consumption_alert")?.total ?? 0),
      incidents: Number(totals?.incidents ?? 0),
      labelIssues: Number(totals?.labelIssues ?? 0),
      countDifferences: Number(totals?.countDifferences ?? 0),
    },
  });
}));

router.get("/traceability", requireAuth, asyncHandler(async (req, res) => {
  const term = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 120) : "";
  if (term.length < 2) { res.json({ query: term, rows: [] }); return; }
  const pattern = `%${term}%`;
  const result = await db.execute(sql`
    WITH latest_snapshot AS (
      SELECT DISTINCT ON (warehouse) warehouse, balance_date, batch_id
      FROM balance_records
      ORDER BY warehouse, balance_date DESC, created_at DESC, id DESC
    ), current_balance AS (
      SELECT br.warehouse, br.type, br.code, SUM(br.quantity)::float AS quantity,
        MAX(br.ultimo_consumo)::text AS last_consumption
      FROM balance_records br
      JOIN latest_snapshot s ON s.warehouse = br.warehouse
        AND s.balance_date = br.balance_date
        AND s.batch_id IS NOT DISTINCT FROM br.batch_id
      GROUP BY br.warehouse, br.type, br.code
    )
    SELECT ir.id AS "recordId", ir.warehouse, p.type, p.code, p.name AS description, p.unit,
      ir.record_date AS "recordDate", ir.physical_count AS "physicalCount",
      ir.previous_balance AS "systemBalance", ir.location, ir.missing_label AS "missingLabel",
      b.lot, b.weight, b.tare, cb.quantity AS "currentBalance", cb.last_consumption AS "lastConsumption"
    FROM inventory_records ir
    JOIN products p ON p.id = ir.product_id
    LEFT JOIN inventory_boxes b ON b.inventory_record_id = ir.id
    LEFT JOIN current_balance cb ON cb.warehouse = p.warehouse AND cb.type = p.type AND cb.code = p.code
    WHERE p.code ILIKE ${pattern} OR p.name ILIKE ${pattern} OR COALESCE(b.lot, '') ILIKE ${pattern}
    ORDER BY ir.record_date DESC, ir.created_at DESC, p.code, b.box_number
    LIMIT 150
  `);
  res.json({ query: term, rows: result.rows });
}));

export default router;
