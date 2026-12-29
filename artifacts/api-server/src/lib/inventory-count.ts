/**
 * inventory-count.ts — única regla para calcular "lo contado" de un producto.
 *
 * Un producto puede pesarse por partes (470 kg + 1000 kg). El conteo vigente es
 * la SUMA de sus registros no reemplazados que pertenecen al mismo grupo:
 *   - dentro de un ciclo: todos los registros de ese ciclo;
 *   - fuera de ciclo:     los registros de la misma fecha.
 * "Recontar desde cero" marca los registros anteriores con `superseded_at`.
 * La diferencia se compara con el saldo del sistema del registro más reciente.
 */
import { and, asc, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  db, inventoryCyclesTable, inventoryCycleProductsTable, inventoryRecordsTable,
} from "@workspace/db";
import { todayPeru } from "./date.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Executor = typeof db | Tx;

export const round3 = (value: number) => Math.round(value * 1000) / 1000;

export interface SystemBalance {
  quantity: number;
  ultimoConsumo: string | null;
  batchId: string | null;
  balanceDate: string | null;
}

/** Último saldo completo del almacén, sumando las ubicaciones de cada producto. */
export async function loadLatestBalances(executor: Executor, warehouse: string): Promise<Map<string, SystemBalance>> {
  const result = await executor.execute(sql`
    WITH latest_snapshot AS (
      SELECT batch_id, balance_date
      FROM balance_records
      WHERE warehouse = ${warehouse}
      ORDER BY balance_date DESC, created_at DESC, id DESC
      LIMIT 1
    )
    SELECT br.type, br.code,
      SUM(br.quantity)::text AS quantity,
      MAX(br.ultimo_consumo)::text AS ultimo_consumo,
      MAX(br.batch_id) AS batch_id,
      MAX(br.balance_date)::text AS balance_date
    FROM balance_records br
    JOIN latest_snapshot s
      ON br.balance_date = s.balance_date
     AND br.batch_id IS NOT DISTINCT FROM s.batch_id
    WHERE br.warehouse = ${warehouse}
    GROUP BY br.type, br.code
  `);
  const balances = new Map<string, SystemBalance>();
  for (const row of result.rows as { type: string | null; code: string; quantity: string; ultimo_consumo: string | null; batch_id: string | null; balance_date: string | null }[]) {
    balances.set(balanceKey(row.type, row.code), {
      quantity: round3(Number(row.quantity)),
      ultimoConsumo: row.ultimo_consumo,
      batchId: row.batch_id,
      balanceDate: row.balance_date,
    });
  }
  return balances;
}

export const balanceKey = (type: string | null | undefined, code: string) => `${type ?? ""}::${code}`;

export interface CountRecord {
  id: string;
  productId: string;
  cycleId: string | null;
  recordDate: string;
  createdAt: Date;
  physicalCount: number | null;
  previousBalance: number;
  supersededAt: Date | null;
}

export interface CountGroup { total: number; parts: number; systemBalance: number; difference: number; latestId: string }

const groupKey = (r: CountRecord) => `${r.productId}::${r.cycleId ? `c:${r.cycleId}` : `d:${r.recordDate}`}`;
const isCurrent = (r: CountRecord) => r.supersededAt === null && r.physicalCount !== null;
const byAge = (a: CountRecord, b: CountRecord) =>
  a.recordDate.localeCompare(b.recordDate) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * Devuelve, por id de registro, el total del grupo al que pertenece.
 * Los registros reemplazados o sin peso no aparecen en el mapa.
 */
export function groupCounts(records: CountRecord[]): Map<string, CountGroup> {
  const groups = new Map<string, CountRecord[]>();
  for (const record of records) {
    if (!isCurrent(record)) continue;
    const key = groupKey(record);
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  const result = new Map<string, CountGroup>();
  for (const members of groups.values()) {
    members.sort(byAge);
    const latest = members[members.length - 1]!;
    const total = round3(members.reduce((sum, r) => sum + Number(r.physicalCount), 0));
    const systemBalance = Number(latest.previousBalance);
    const group = { total, parts: members.length, systemBalance, difference: round3(total - systemBalance), latestId: latest.id };
    for (const member of members) result.set(member.id, group);
  }
  return result;
}

/**
 * SELECT con el conteo vigente de cada producto (product_id, record_id,
 * previous_balance, physical_count). Se usa como subconsulta en estadísticas.
 */
export const currentCountsSql = sql`
  SELECT l.product_id, l.id AS record_id, l.previous_balance,
    (
      SELECT ROUND(SUM(part.physical_count)::numeric, 3)::double precision
      FROM inventory_records part
      WHERE part.product_id = l.product_id
        AND part.superseded_at IS NULL
        AND part.physical_count IS NOT NULL
        AND part.cycle_id IS NOT DISTINCT FROM l.cycle_id
        AND (l.cycle_id IS NOT NULL OR part.record_date = l.record_date)
    ) AS physical_count
  FROM (
    SELECT DISTINCT ON (ir.product_id) ir.*
    FROM inventory_records ir
    WHERE ir.superseded_at IS NULL AND ir.physical_count IS NOT NULL
    ORDER BY ir.product_id, ir.record_date DESC, ir.created_at DESC, ir.id DESC
  ) l
`;

/**
 * Bloquea y devuelve el ciclo activo del almacén. El bloqueo ordena los conteos
 * simultáneos y evita que uno entre mientras otro usuario cierra el ciclo.
 */
export async function lockActiveCycle(tx: Tx, warehouse: string) {
  const [cycle] = await tx.select().from(inventoryCyclesTable)
    .where(and(eq(inventoryCyclesTable.warehouse, warehouse), eq(inventoryCyclesTable.status, "active")))
    .orderBy(desc(inventoryCyclesTable.createdAt))
    .limit(1)
    .for("update");
  return cycle;
}

export async function lockCycle(tx: Tx, cycleId: string) {
  const [cycle] = await tx.select().from(inventoryCyclesTable)
    .where(eq(inventoryCyclesTable.id, cycleId)).limit(1).for("update");
  return cycle;
}

const recordOrder = [asc(inventoryRecordsTable.recordDate), asc(inventoryRecordsTable.createdAt), asc(inventoryRecordsTable.id)] as const;

/**
 * Recalcula un producto del ciclo a partir de sus registros vigentes.
 * `newCount` indica que se acaba de pesar o de poner al día el saldo: limpia la alerta de consumo y la
 * verificación. Sin él (editar o borrar), la alerta se conserva.
 */
export async function recalcCycleProduct(
  tx: Tx, cycleId: string, productId: string,
  newCount?: { balance: SystemBalance | undefined },
): Promise<void> {
  const [current] = await tx.select().from(inventoryCycleProductsTable)
    .where(and(eq(inventoryCycleProductsTable.cycleId, cycleId), eq(inventoryCycleProductsTable.productId, productId)))
    .limit(1);
  if (!current) return;

  const parts = await tx.select().from(inventoryRecordsTable)
    .where(and(
      eq(inventoryRecordsTable.cycleId, cycleId),
      eq(inventoryRecordsTable.productId, productId),
      isNull(inventoryRecordsTable.supersededAt),
      isNotNull(inventoryRecordsTable.physicalCount),
    ))
    .orderBy(...recordOrder);

  const latest = parts[parts.length - 1];
  if (!latest) {
    await tx.update(inventoryCycleProductsTable).set({
      status: "pending", physicalCount: null, finalQuantity: null, countedDate: null, countedBy: null,
      difference: null, inventoryRecordId: null, finalUltimoConsumo: null, finalBalanceBatchId: null,
      updatedAt: new Date(),
    }).where(eq(inventoryCycleProductsTable.id, current.id));
    return;
  }

  const total = round3(parts.reduce((sum, part) => sum + Number(part.physicalCount), 0));
  const difference = round3(total - latest.previousBalance);
  const unchanged = current.physicalCount === total && current.difference === difference;
  const keepsStatus = !newCount && (current.status === "consumption_alert" || (current.status === "verified" && unchanged));
  await tx.update(inventoryCycleProductsTable).set({
    status: keepsStatus ? current.status : "counted",
    physicalCount: total,
    finalQuantity: total,
    difference,
    countedDate: latest.recordDate,
    countedBy: latest.registeredBy,
    inventoryRecordId: latest.id,
    ...(newCount ? {
      finalUltimoConsumo: newCount.balance?.ultimoConsumo ?? null,
      finalBalanceBatchId: newCount.balance?.batchId ?? null,
    } : {}),
    updatedAt: new Date(),
  }).where(eq(inventoryCycleProductsTable.id, current.id));
}

export interface BalanceChange { quantity: number; balanceDate: string | null; ultimoConsumo: string | null; consumptionAlert: boolean }

/** Días en que un conteo sin ciclo todavía puede ponerse al día con el saldo. */
const LOOSE_COUNT_DAYS = 7;

/**
 * Un conteo se puede comparar con el último saldo mientras su inventario siga
 * abierto: el ciclo activo o, en almacenes sin ciclo, la última semana. En los
 * cerrados el saldo de hoy ya no tiene relación con lo que se pesó.
 */
export function isOpenCount(record: { cycleId: string | null; recordDate: string }, activeCycleId: string | undefined): boolean {
  if (activeCycleId || record.cycleId) return record.cycleId === activeCycleId;
  return record.recordDate >= todayPeru(new Date(Date.now() - LOOSE_COUNT_DAYS * 86_400_000));
}

/** Último saldo cargado, si ya no es el que usó el conteo o si NOW avisó de un consumo. */
export function balanceChangeOf(group: CountGroup, balance: SystemBalance | undefined, consumptionAlert: boolean): BalanceChange | null {
  if (!balance || (!consumptionAlert && round3(balance.quantity - group.systemBalance) === 0)) return null;
  return { quantity: balance.quantity, balanceDate: balance.balanceDate, ultimoConsumo: balance.ultimoConsumo, consumptionAlert };
}

/** Actualiza los contadores que se muestran en el ciclo. */
export async function refreshCycleCounters(tx: Tx, cycleId: string) {
  const rows = await tx.select({ status: inventoryCycleProductsTable.status, count: count() })
    .from(inventoryCycleProductsTable)
    .where(eq(inventoryCycleProductsTable.cycleId, cycleId))
    .groupBy(inventoryCycleProductsTable.status);
  const of = (...statuses: string[]) => rows
    .filter(row => statuses.includes(row.status)).reduce((sum, row) => sum + Number(row.count), 0);
  const counters = {
    totalProducts: rows.reduce((sum, row) => sum + Number(row.count), 0),
    countedProducts: of("counted", "verified"),
    withoutMovement: of("without_movement"),
  };
  await tx.update(inventoryCyclesTable).set({ ...counters, updatedAt: new Date() })
    .where(eq(inventoryCyclesTable.id, cycleId));
  return { ...counters, pending: of("pending", "assigned"), consumptionAlert: of("consumption_alert"), skipped: of("skipped") };
}

/** Marca como reemplazados los registros vigentes del grupo (ciclo o fecha). */
export async function supersedeCounts(
  tx: Tx, group: { productId: string; warehouse: string; cycleId: string | null; recordDate: string },
): Promise<number> {
  const replaced = await tx.update(inventoryRecordsTable)
    .set({ supersededAt: new Date(), updatedAt: new Date() })
    .where(and(
      eq(inventoryRecordsTable.productId, group.productId),
      eq(inventoryRecordsTable.warehouse, group.warehouse),
      isNull(inventoryRecordsTable.supersededAt),
      group.cycleId
        ? eq(inventoryRecordsTable.cycleId, group.cycleId)
        : and(isNull(inventoryRecordsTable.cycleId), eq(inventoryRecordsTable.recordDate, group.recordDate)),
    ))
    .returning({ id: inventoryRecordsTable.id });
  return replaced.length;
}

/**
 * Interpreta una cantidad de Excel. Devuelve null si no es un número claro.
 * "1,470.50" → 1470.5 · "1.470,50" → 1470.5 · "25,5" → 25.5
 * "1,470" es ambiguo (¿mil o uno?) y se rechaza en vez de adivinar.
 */
export function parseQuantity(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value ?? "").trim().replace(/\s+/g, "");
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (/^-?\d{1,3}(,\d{3})+\.\d+$/.test(text) || /^-?\d{1,3}(,\d{3}){2,}$/.test(text)) return Number(text.replace(/,/g, ""));
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(text)) return Number(text.replace(/\./g, "").replace(",", "."));
  if (/^-?\d{1,3}(\.\d{3}){2,}$/.test(text)) return Number(text.replace(/\./g, ""));
  if (/^-?\d+,\d+$/.test(text) && !/^-?[1-9]\d{0,2},\d{3}$/.test(text)) return Number(text.replace(",", "."));
  return null;
}
