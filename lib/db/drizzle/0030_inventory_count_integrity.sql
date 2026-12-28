-- Integridad de la toma de inventario.
-- 1) Registra columnas/tablas que el código usa pero que nunca entraron al
--    journal (0013, 0014, 0015 y campos creados a mano). Es idempotente: en la
--    base de producción, donde ya existen, no cambia nada.
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_status" text DEFAULT 'NONE';
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_score" integer DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_file_id" text;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_file_name" text;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_match_reason" text;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_matched_by" text;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_last_checked_at" timestamp;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_extracted_data" jsonb;
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "msds_extracted_at" timestamp;
--> statement-breakpoint
ALTER TABLE "immobilized_products" ADD COLUMN IF NOT EXISTS "photos" jsonb;
--> statement-breakpoint
ALTER TABLE "samples" ADD COLUMN IF NOT EXISTS "photos" jsonb;
--> statement-breakpoint
ALTER TABLE "final_disposition" ADD COLUMN IF NOT EXISTS "photos" jsonb;
--> statement-breakpoint
ALTER TABLE "inventory_boxes" ADD COLUMN IF NOT EXISTS "tare" numeric;
--> statement-breakpoint
ALTER TABLE "inventory_records" ADD COLUMN IF NOT EXISTS "missing_label" boolean DEFAULT false;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "inventory_rounds" (
  "id" text PRIMARY KEY,
  "warehouse" text NOT NULL,
  "round_number" integer NOT NULL,
  "balance_date" date,
  "status" text NOT NULL DEFAULT 'active',
  "total_system_balance" double precision DEFAULT 0,
  "total_physical" double precision DEFAULT 0,
  "difference" double precision DEFAULT 0,
  "record_count" integer DEFAULT 0,
  "started_at" timestamp NOT NULL DEFAULT now(),
  "closed_at" timestamp,
  "closed_by" text REFERENCES "users"("id"),
  "notes" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_rounds_warehouse_idx" ON "inventory_rounds" ("warehouse");
--> statement-breakpoint
ALTER TABLE "inventory_records" ADD COLUMN IF NOT EXISTS "round_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_records_round_idx" ON "inventory_records" ("round_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_records_warehouse_date_idx" ON "inventory_records" ("warehouse", "record_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_records_product_date_idx" ON "inventory_records" ("product_id", "record_date");
--> statement-breakpoint
-- 2) Cada conteo queda atado a su ciclo; un reconteo marca como reemplazados
--    los registros anteriores sin borrarlos.
ALTER TABLE "inventory_records" ADD COLUMN IF NOT EXISTS "cycle_id" text REFERENCES "inventory_cycles"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "inventory_records" ADD COLUMN IF NOT EXISTS "superseded_at" timestamp;
--> statement-breakpoint
-- 3) Identificador que envía el formulario para no guardar dos veces el mismo conteo.
ALTER TABLE "inventory_records" ADD COLUMN IF NOT EXISTS "client_request_id" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "inv_records_client_request_uniq" ON "inventory_records" ("client_request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_records_cycle_product_idx" ON "inventory_records" ("cycle_id", "product_id");
--> statement-breakpoint
-- 4) Vincula al ciclo activo los conteos registrados desde que ese ciclo se creó.
--    No recalcula el tablero: eso se hace con el botón "Recalcular".
UPDATE "inventory_records" AS r
SET "cycle_id" = c."id"
FROM (
  SELECT DISTINCT ON ("warehouse") "id", "warehouse", "created_at"
  FROM "inventory_cycles" WHERE "status" = 'active'
  ORDER BY "warehouse", "created_at" DESC
) AS c
WHERE r."warehouse" = c."warehouse"
  AND r."cycle_id" IS NULL
  AND r."created_at" >= c."created_at";
