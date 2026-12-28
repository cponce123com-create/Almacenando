import { pgTable, text, timestamp, doublePrecision, date, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { productsTable } from "./products";
import { usersTable } from "./users";
import { locationsTable } from "./locations";
import { inventoryCyclesTable } from "./inventory-cycles";

export const inventoryRecordsTable = pgTable(
  "inventory_records",
  {
    id: text("id").primaryKey(),
    warehouse: text("warehouse").notNull().default("General"),
    productId: text("product_id").notNull().references(() => productsTable.id),
    recordDate: date("record_date").notNull(),
    previousBalance: doublePrecision("previous_balance").notNull().default(0),
    inputs: doublePrecision("inputs").notNull().default(0),
    outputs: doublePrecision("outputs").notNull().default(0),
    finalBalance: doublePrecision("final_balance").notNull().default(0),
    physicalCount: doublePrecision("physical_count"),
    photoUrl: text("photo_url"),
    responsible: text("responsible"),
    location: text("location"),
    locationId: text("location_id").references(() => locationsTable.id),
    roundId: text("round_id"),
    /** Ciclo de conteo al que pertenece. Null = conteo fuera de ciclo. */
    cycleId: text("cycle_id").references(() => inventoryCyclesTable.id, { onDelete: "set null" }),
    /** Fecha en que un "Recontar desde cero" reemplazó este registro. Null = vigente. */
    supersededAt: timestamp("superseded_at"),
    /** Identificador del formulario; evita guardar dos veces el mismo conteo. */
    clientRequestId: text("client_request_id"),
    missingLabel: boolean("missing_label").default(false),
    notes: text("notes"),
    registeredBy: text("registered_by").notNull().references(() => usersTable.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("inv_records_warehouse_date_idx").on(t.warehouse, t.recordDate),
    index("inv_records_product_date_idx").on(t.productId, t.recordDate),
    index("inv_records_cycle_product_idx").on(t.cycleId, t.productId),
    uniqueIndex("inv_records_client_request_uniq").on(t.clientRequestId),
  ]
);

export const insertInventoryRecordSchema = createInsertSchema(inventoryRecordsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertInventoryRecord = z.infer<typeof insertInventoryRecordSchema>;
export type InventoryRecord = typeof inventoryRecordsTable.$inferSelect;
