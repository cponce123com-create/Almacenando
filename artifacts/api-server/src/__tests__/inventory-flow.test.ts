/**
 * Flujo real de la toma de inventario contra PostgreSQL embebido (PGlite) con
 * las migraciones del repo. A diferencia de inventory.test.ts, aquí no se simula
 * la base: se comprueban los números que ve el almacén.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import fs from "fs";
import path from "path";
import request from "supertest";
import * as XLSX from "xlsx";

vi.mock("@workspace/db", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../../../lib/db/src/schema/index.js");
  const client = new PGlite();
  return { ...schema, client, db: drizzle(client, { schema }) };
});
vi.mock("../lib/google-drive.js", () => ({
  uploadFileToDrive: vi.fn().mockRejectedValue(new Error("Drive no disponible")),
}));

import * as dbModule from "@workspace/db";
import inventoryRouter from "../routes/inventory.js";
import cyclesRouter from "../routes/inventory-cycles.js";
import cuadreRouter from "../routes/cuadre.js";
import roundsRouter from "../routes/rounds.js";
import reportsRouter from "../routes/reports.js";
import workCenterRouter from "../routes/work-center.js";
import { parseQuantity } from "../lib/inventory-count.js";
import { isIsoDate, todayPeru } from "../lib/date.js";

const client = (dbModule as unknown as { client: { exec(q: string): Promise<unknown>; query<T>(q: string, p?: unknown[]): Promise<{ rows: T[] }>; close(): Promise<void> } }).client;
const rows = async <T = Record<string, unknown>>(q: string, p?: unknown[]) => (await client.query<T>(q, p)).rows;

const app = express();
app.use(express.json());
app.use("/inventory", inventoryRouter);
app.use("/inventory-cycles", cyclesRouter);
app.use("/cuadre", cuadreRouter);
app.use("/rounds", roundsRouter);
app.use("/reports", reportsRouter);
app.use("/work-center", workCenterRouter);

const token = (role: string) => jwt.sign(
  { tokenType: "access", userId: `u-${role}`, email: `${role}@t.pe`, role, jti: `${role}-${Math.random()}` },
  process.env.SESSION_SECRET!, { expiresIn: "1h" },
);
const as = (role: string) => ({ Authorization: `Bearer ${token(role)}` });

type Box = { weight?: string; tare?: string; lot?: string };
const count = (productId: string, boxes: Box[], extra: Record<string, unknown> = {}, role = "operator") =>
  request(app).post("/inventory").set(as(role)).send({
    warehouse: "Q1", productId, recordDate: "2026-12-28", previousBalance: "1", boxesData: JSON.stringify(boxes), ...extra,
  });
const cycleProduct = async (productId: string) => (await rows<{ status: string; physical_count: number | null; difference: number | null }>(
  "select status, physical_count, difference from inventory_cycle_products where product_id = $1", [productId]))[0];
const importRows = (data: Record<string, unknown>[]) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), "Inventario");
  return request(app).post("/inventory/import").set(as("supervisor")).field("warehouse", "Q1")
    .attach("file", XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, "conteo.xlsx");
};
const sheet = async (req: request.Test, name: string) => {
  const res = await req.set(as("admin")).buffer(true).parse((r, cb) => {
    const chunks: Buffer[] = []; r.on("data", (c: Buffer) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
  });
  expect(res.status).toBe(200);
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(XLSX.read(res.body as Buffer).Sheets[name]!);
};

let cycleId: string;

beforeAll(async () => {
  // Solo lo registrado en el journal: es lo que recibe una base nueva en Render.
  const folder = path.resolve(import.meta.dirname, "../../../../lib/db/drizzle");
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  for (const { tag } of journal.entries) await client.exec(fs.readFileSync(path.join(folder, `${tag}.sql`), "utf8"));
}, 60_000);
afterAll(() => client.close());

beforeEach(async () => {
  await client.exec("truncate users, products, balance_records, inventory_records, inventory_cycles, inventory_rounds, cuadre_records, audit_logs cascade");
  for (const role of ["admin", "supervisor", "operator"]) {
    await rows("insert into users(id,email,name,password_hash,role) values ($1,$1,$1,'x',$2::warehouse_role)", [`u-${role}`, role]);
  }
  for (let i = 1; i <= 4; i++) {
    await rows("insert into products(id,warehouse,type,code,name,category,unit) values ($1,'Q1','Q',$2,'Producto','Q','KG')", [`p${i}`, `000${i}-0001`]);
    await rows("insert into balance_records(id,warehouse,type,code,product_description,unit,quantity,balance_date,ultimo_consumo,batch_id,source,registered_by) values ($1,'Q1','Q',$2,'x','KG',1470,'2026-12-27','2026-12-01','b1','NOW','u-admin')", [`b${i}`, `000${i}-0001`]);
  }
  await rows("insert into products(id,warehouse,type,code,name,category,unit) values ('qp','QP','Q','0900-0001','qp','Q','KG')");
  // Conteo de un inventario anterior, previo al ciclo.
  await rows("insert into inventory_records(id,warehouse,product_id,record_date,previous_balance,physical_count,registered_by,created_at) values ('old','Q1','p4','2026-06-15',900,900,'u-operator','2026-06-15')");
  cycleId = (await request(app).post("/inventory-cycles").set(as("supervisor")).send({ warehouse: "Q1", name: "Diciembre", startDate: "2026-12-28" })).body.id;
});

describe("conteo por partes", () => {
  it("suma las partes pesadas en el mismo ciclo y usa el saldo del servidor", async () => {
    await count("p1", [{ weight: "470" }]);
    await count("p1", [{ weight: "1000" }]);
    expect(await cycleProduct("p1")).toEqual({ status: "counted", physical_count: 1470, difference: 0 });

    const stats = (await request(app).get("/inventory/stats?warehouse=Q1").set(as("admin"))).body;
    expect(stats).toMatchObject({ exact: 2, shortage: 0, surplus: 0 });
    const list = (await request(app).get("/inventory?productId=p1").set(as("admin"))).body.data;
    expect(list.map((r: any) => r.countGroup.difference)).toEqual([0, 0]);
    const previous = (await request(app).get("/inventory/product-count?productId=p1").set(as("operator"))).body;
    expect(previous).toMatchObject({ total: 1470, systemBalance: 1470, balanceDate: "2026-12-27", needsRecount: false });
    expect(previous.parts).toHaveLength(2);
  });

  it("recontar desde cero reemplaza las partes anteriores sin borrarlas", async () => {
    await count("p1", [{ weight: "470" }]);
    const res = await count("p1", [{ weight: "1400" }], { countMode: "replace" });
    expect(res.body.replaced).toBe(1);
    expect(await cycleProduct("p1")).toMatchObject({ physical_count: 1400, difference: -70 });
    expect(await rows("select id from inventory_records where product_id='p1'")).toHaveLength(2);
  });

  it("tras un consumo posterior, el siguiente conteo reemplaza al anterior", async () => {
    await count("p1", [{ weight: "1470" }]);
    await rows("update inventory_cycle_products set status='consumption_alert' where product_id='p1'");
    expect((await request(app).get("/inventory/product-count?productId=p1").set(as("operator"))).body.needsRecount).toBe(true);
    await count("p1", [{ weight: "1400" }]);
    expect(await cycleProduct("p1")).toMatchObject({ status: "counted", physical_count: 1400 });
  });

  it("no mezcla inventarios de otras fechas ni ciclos", async () => {
    await count("p4", [{ weight: "100" }]);
    expect(await cycleProduct("p4")).toMatchObject({ physical_count: 100 });
    const progress = (await request(app).get("/inventory/progress?warehouse=Q1&type=Q").set(as("admin"))).body;
    expect(progress).toMatchObject({ totalProducts: 4, inventoried: 1 });
  });
});

describe("actualizar el saldo de un conteo", () => {
  /** Reemplaza el saldo de p1, como al cargar NOW otra vez. */
  const reload = (quantity: number) => rows("update balance_records set quantity=$1, balance_date='2026-12-29', ultimo_consumo='2026-12-29', batch_id='b2' where id='b1'", [quantity])
    .then(() => rows("update balance_records set balance_date='2026-12-29', batch_id='b2'"));
  const log = async (productId = "p1") => (await request(app).get(`/inventory?productId=${productId}`).set(as("admin"))).body.data;
  const refresh = (id: string, role = "supervisor") => request(app).post(`/inventory/${id}/refresh-balance`).set(as(role));

  it("señala el conteo, compara todas sus partes con el último saldo y quita la alerta", async () => {
    await count("p1", [{ weight: "465" }]);
    await count("p1", [{ weight: "1000" }]);
    expect((await log()).map((r: any) => r.balanceChange)).toEqual([null, null]);
    await reload(1465);
    await rows("update inventory_cycle_products set status='consumption_alert' where product_id='p1'");
    const [record] = await log();
    expect(record).toMatchObject({ countGroup: { difference: -5 }, balanceChange: { quantity: 1465, balanceDate: "2026-12-29", ultimoConsumo: "2026-12-29", consumptionAlert: true } });

    const res = await refresh(record.id);
    expect(res.body).toEqual({ previousBalance: 1465, balanceDate: "2026-12-29", difference: 0 });
    expect(await cycleProduct("p1")).toEqual({ status: "counted", physical_count: 1465, difference: 0 });
    expect((await log()).map((r: any) => [r.previousBalance, r.balanceChange])).toEqual([[1465, null], [1465, null]]);
    // La alerta no vuelve con el mismo consumo.
    expect(await rows("select final_ultimo_consumo::text as d, final_balance_batch_id as b from inventory_cycle_products where product_id='p1'")).toEqual([{ d: "2026-12-29", b: "b2" }]);
    const [audit] = await rows<{ details: string }>("select details::text as details from audit_logs where resource='inventory_record' and details::text like '%refresh_balance%'");
    expect(audit!.details).toContain("1470");
  });

  it("detecta consumos de pocos gramos", async () => {
    await count("p1", [{ weight: "1470" }]);
    await reload(1469.995);
    expect((await log())[0].balanceChange).toMatchObject({ quantity: 1469.995, consumptionAlert: false });
  });

  it("no toca inventarios cerrados, reemplazados ni productos sin saldo, y pide supervisor", async () => {
    await count("p1", [{ weight: "1470" }]);
    await reload(1400);
    const [{ id }] = await log();
    expect((await refresh(id, "operator")).status).toBe(403);
    expect((await refresh("old")).status).toBe(409);
    expect((await log("p4"))[0].balanceChange).toBeNull();
    expect((await refresh("nada")).status).toBe(404);

    await count("p1", [{ weight: "1400" }], { countMode: "replace" });
    expect((await refresh(id)).status).toBe(409);
    const [current] = await log();
    await rows("delete from balance_records where id='b1'");
    expect((await log())[0].balanceChange).toBeNull();
    expect((await refresh(current.id)).status).toBe(409);

    await request(app).post(`/inventory-cycles/${cycleId}/close`).set(as("supervisor")).send({ markPendingAsSkipped: true });
    expect((await refresh(current.id)).body.error).toMatch(/cerrado/);
  });
});

describe("avance del conteo", () => {
  const context = async () => (await request(app).get("/inventory/count-context?warehouse=Q1").set(as("operator"))).body;

  it("indica ubicaciones y productos ya contados, con la última primero", async () => {
    await rows("insert into locations(id,warehouse,shelf,type) values ('test-n1','Q1','Nivel 1','shelf') on conflict do nothing");
    expect(await context()).toMatchObject({ cycle: { name: "Diciembre", totalProducts: 4 }, products: [], locations: [] });
    await count("p1", [{ weight: "470" }], { locationId: "test-n1", location: "Nivel 1" });
    await count("p2", [{ weight: "10" }], { locationId: "test-n1", location: "Nivel 1" });
    await count("p1", [{ weight: "1000" }], { location: "Pasillo" });
    const body = await context();
    expect(body.locations).toMatchObject([
      { locationId: null, label: "Pasillo", products: 1, countedBy: "u-operator" },
      { locationId: "test-n1", label: "Nivel 1", products: 2 },
    ]);
    expect(body.products).toEqual(expect.arrayContaining([{ productId: "p1", total: 1470 }, { productId: "p2", total: 10 }]));
  });

  it("deja fuera lo reemplazado por un reconteo", async () => {
    await count("p1", [{ weight: "5" }], { location: "Pasillo" });
    await count("p1", [{ weight: "7" }], { location: "Rampa", countMode: "replace" });
    expect((await context()).locations.map((l: any) => l.label)).toEqual(["Rampa"]);
  });
});

describe("registro", () => {
  it("descuenta la tara y acepta coma decimal", async () => {
    await count("p1", [{ weight: "210,5", tare: "10" }, { weight: "20", tare: "1.8", lot: "L1" }]);
    expect(await cycleProduct("p1")).toMatchObject({ physical_count: 218.7 });
  });

  it.each([
    ["solo lote", [{ lot: "L-55" }], { physicalCount: "0" }],
    ["vacío", [], {}],
    ["tara mayor", [{ weight: "5", tare: "10" }], {}],
    ["fecha inválida", [{ weight: "5" }], { recordDate: "28/12/2026" }],
  ])("rechaza un conteo %s y deja el producto pendiente", async (_name, boxes, extra) => {
    expect((await count("p1", boxes, extra)).status).toBe(400);
    expect(await cycleProduct("p1")).toMatchObject({ status: "pending" });
  });

  it("registra cero solo cuando se confirma que no hay stock", async () => {
    expect((await count("p1", [], { confirmZero: true })).status).toBe(201);
    expect(await cycleProduct("p1")).toEqual({ status: "counted", physical_count: 0, difference: -1470 });
  });

  it("rechaza un producto de otro almacén", async () => {
    expect((await count("qp", [{ weight: "10" }])).status).toBe(400);
  });

  it("no duplica un envío repetido, ni siquiera simultáneo", async () => {
    const send = () => count("p1", [{ weight: "1470" }], { clientRequestId: "form-12345" });
    const results = await Promise.all([send(), send(), send()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 201]);
    expect(await rows("select id from inventory_records where product_id='p1'")).toHaveLength(1);
    expect((await count("p1", [{ weight: "9" }], { clientRequestId: "form-12345" })).status).toBe(409);
  });

  it("avisa cuando una foto no se pudo subir", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const res = await request(app).post("/inventory").set(as("operator"))
      .field({ warehouse: "Q1", productId: "p1", recordDate: "2026-12-28", boxesData: JSON.stringify([{ weight: "5" }]) })
      .attach("photo0", png, { filename: "a.png", contentType: "image/png" });
    expect(res.status).toBe(201);
    expect(res.body.photoWarnings).toBe(1);
  });
});

describe("editar y borrar", () => {
  const edit = (id: string, body: Record<string, unknown>, role = "operator") =>
    request(app).put(`/inventory/${id}`).set(as(role)).send(body);

  it("solo un supervisor cambia el saldo del sistema, y queda auditado", async () => {
    const { id } = (await count("p1", [{ weight: "1400" }])).body;
    expect((await edit(id, { previousBalance: "1400" })).status).toBe(403);
    expect(await cycleProduct("p1")).toMatchObject({ difference: -70 });
    expect((await edit(id, { previousBalance: "1400" }, "supervisor")).status).toBe(200);
    expect(await cycleProduct("p1")).toMatchObject({ difference: 0 });
    await vi.waitFor(async () => {
      const [log] = await rows<{ details: any }>("select details from audit_logs where resource_id=$1 and action='update'", [id]);
      expect(log?.details.changes).toEqual({ previousBalance: { before: 1470, after: 1400 } });
    });
  });

  it("editar una nota no toca otros campos ni borra la alerta de consumo", async () => {
    const { id } = (await count("p1", [{ weight: "1400" }], { location: "Rack 1" })).body;
    await rows("update inventory_cycle_products set status='consumption_alert' where product_id='p1'");
    expect((await edit(id, { notes: "ok" })).status).toBe(200);
    expect(await cycleProduct("p1")).toEqual({ status: "consumption_alert", physical_count: 1400, difference: -70 });
    expect((await rows("select warehouse, previous_balance, location from inventory_records where id=$1", [id]))[0])
      .toEqual({ warehouse: "Q1", previous_balance: 1470, location: "Rack 1" });
  });

  it("al borrar el único conteo, el producto vuelve a pendiente", async () => {
    const { id } = (await count("p4", [{ weight: "99999" }])).body;
    await request(app).delete(`/inventory/${id}`).set(as("supervisor")).expect(200);
    expect(await cycleProduct("p4")).toEqual({ status: "pending", physical_count: null, difference: null });
  });

  it("un ciclo cerrado no admite cambios en sus conteos", async () => {
    const { id } = (await count("p1", [{ weight: "1400" }])).body;
    const closed = await request(app).post(`/inventory-cycles/${cycleId}/close`).set(as("supervisor")).send({ markPendingAsSkipped: true });
    expect(closed.body).toMatchObject({ status: "closed", countedProducts: 1, pendingProducts: 0, skippedProducts: 3 });
    const [closedCycle] = (await request(app).get("/inventory-cycles/history?warehouse=Q1").set(as("admin"))).body.data;
    expect(closedCycle).toMatchObject({ countedProducts: 1, pending: 0, skipped: 3 });
    expect((await edit(id, { notes: "x" }, "admin")).status).toBe(409);
    expect((await request(app).delete(`/inventory/${id}`).set(as("admin"))).status).toBe(409);
    // Un conteo posterior queda fuera del ciclo cerrado.
    await count("p1", [{ weight: "5" }]);
    expect(await cycleProduct("p1")).toMatchObject({ physical_count: 1400 });
  });
});

describe("ciclo", () => {
  it("recalcular no arrastra conteos anteriores y conserva lo verificado", async () => {
    await count("p1", [{ weight: "1400" }]);
    await request(app).patch(`/inventory-cycles/${cycleId}/products/p1`).set(as("supervisor")).send({ status: "verified" }).expect(200);
    await request(app).patch(`/inventory-cycles/${cycleId}/products/p2`).set(as("supervisor")).send({ status: "verified" }).expect(409);
    await request(app).post(`/inventory-cycles/${cycleId}/sync`).set(as("supervisor")).expect(200);
    expect((await cycleProduct("p1"))?.status).toBe("verified");
    expect((await cycleProduct("p4"))?.status).toBe("pending");
    const summary = (await request(app).get(`/inventory-cycles/${cycleId}/summary`).set(as("admin"))).body;
    expect(summary.differences).toMatchObject({ shortage: 1, exactMatch: 0, notCounted: 3 });
    expect(summary.sessions).toEqual([{ date: "2026-12-28", productCount: 1, recordCount: 1 }]);
  });

  it("los Excel muestran el conteo del ciclo, sin sumar inventarios viejos", async () => {
    await count("p4", [{ weight: "470" }]);
    await count("p4", [{ weight: "1000" }]);
    const consolidated = await sheet(request(app).post("/reports/export/consolidated-cycles").send({ cycleIds: [cycleId] }), "Resumen Consolidado");
    expect(consolidated.find(r => r["Código"] === "0004-0001")).toMatchObject({ "Categoría": "Auxiliar", "Conteo Físico": 1470, "Diferencia": 0 });
    const diff = await sheet(request(app).get(`/reports/export/inventory-cycle-progress?cycleId=${cycleId}`), "Diferencias");
    expect(diff.find(r => r["Código"] === "0004-0001")).toMatchObject({ "Categoría": "Auxiliar", "Saldo al Contar": 1470, "Conteo Físico": 1470, "Diferencia": 0 });
    const inventory = await sheet(request(app).get("/reports/export/inventory"), "Inventario");
    expect(inventory.map(r => r["Diferencia del Producto"])).toEqual([0, 0, 0]);
  });

  it("el Excel del ciclo abierto usa el último saldo cargado, no el del inicio", async () => {
    await count("p1", [{ weight: "1400" }]);
    await rows("delete from balance_records");
    for (const i of [1, 2]) {
      await rows("insert into balance_records(id,warehouse,type,code,product_description,unit,quantity,balance_date,ultimo_consumo,batch_id,source,registered_by) values ($1,'Q1','Q',$2,'x','KG',1200,'2026-12-29','2026-12-28','b2','NOW','u-admin')", [`n${i}`, `000${i}-0001`]);
    }
    const url = `/reports/export/inventory-cycle-progress?cycleId=${cycleId}`;
    const [counted, pending] = await sheet(request(app).get(url), "Diferencias");
    // La diferencia sigue siendo contra el saldo del momento del conteo.
    expect(counted).toMatchObject({ "Saldo NOW": 1200, "Saldo al Contar": 1470, "Conteo Físico": 1400, "Diferencia": -70 });
    expect(pending).toMatchObject({ "Saldo NOW": 1200, "Estado": "Pendiente" });
    expect(pending).not.toHaveProperty("Saldo Inicial");
    expect(Math.round(Number(pending!["Últ. Consumo"]))).toBe(46384); // 28/12/2026 en número de Excel

    await request(app).post(`/inventory-cycles/${cycleId}/close`).set(as("supervisor")).send({ markPendingAsSkipped: true });
    const [closed] = await sheet(request(app).get(url), "Diferencias");
    expect(closed).toMatchObject({ "Saldo Inicial": 1470, "Diferencia": -70 });
    expect(closed).not.toHaveProperty("Saldo NOW");
  });

  it("el registro devuelve primero lo último guardado y el avance dice cuándo se contó", async () => {
    await count("p2", [{ weight: "10" }]);
    await count("p1", [{ weight: "20" }]);
    await rows("update inventory_records set created_at = '2026-12-28T10:00:00' where product_id = 'p2'");
    await rows("update inventory_records set created_at = '2026-12-28T15:30:00' where product_id = 'p1'");
    const { data } = (await request(app).get("/inventory?warehouse=Q1").set(as("admin"))).body;
    expect(data.map((r: any) => r.productId)).toEqual(["p1", "p2", "p4"]);
    const { products } = (await request(app).get(`/inventory-cycles/${cycleId}/progress`).set(as("admin"))).body;
    const countedAt = Object.fromEntries(products.map((p: any) => [p.productId, p.countedAt]));
    // El mismo instante en las dos pantallas.
    expect(countedAt).toMatchObject({ p1: data[0].createdAt, p2: "2026-12-28T10:00:00.000Z", p3: null });
  });

  it("el avance distingue colorantes de auxiliares", async () => {
    await rows("update products set category='Colorante' where id='p2'");
    const { products } = (await request(app).get(`/inventory-cycles/${cycleId}/progress`).set(as("admin"))).body;
    expect(Object.fromEntries(products.map((p: any) => [p.productId, p.category]))).toMatchObject({ p1: "Auxiliar", p2: "Colorante" });
  });

  it("el centro de trabajo no reporta faltantes por partes", async () => {
    await count("p1", [{ weight: "470" }]);
    await count("p1", [{ weight: "1000" }]);
    await count("p2", [{ weight: "1400" }]);
    const res = await request(app).get("/work-center/summary?warehouse=Q1").set(as("admin"));
    expect(res.body.incidents.map((r: any) => r.productId)).toEqual(["p2"]);
  });
});

describe("importar Excel", () => {
  it("compara con el saldo real y suma las filas del mismo producto", async () => {
    const res = await importRows([{ Codigo: "0001-0001", "Cantidad fisica": 470 }, { Codigo: "0001-0001", "Cantidad fisica": "1,000.00" }]);
    expect(res.body).toMatchObject({ inserted: 2, errors: [] });
    expect(await cycleProduct("p1")).toEqual({ status: "counted", physical_count: 1470, difference: 0 });
  });

  it("subir dos veces el mismo archivo no duplica", async () => {
    await importRows([{ codigo: "0001-0001", cantidad_fisica: 1470 }]);
    expect((await importRows([{ codigo: "0001-0001", cantidad_fisica: 1470 }])).body.replaced).toBe(1);
    expect(await cycleProduct("p1")).toMatchObject({ physical_count: 1470 });
  });

  it("no guarda un total incompleto si una fila del producto falla", async () => {
    const res = await importRows([{ codigo: "0001-0001", cantidad_fisica: 470 }, { codigo: "0001-0001", cantidad_fisica: "1,470" }]);
    expect(res.body.inserted).toBe(0);
    expect(await cycleProduct("p1")).toMatchObject({ status: "pending" });
  });

  it("descarga la plantilla", async () => {
    expect((await request(app).get("/inventory/template").set(as("supervisor"))).status).toBe(200);
  });

  it.each([
    [1470.5, 1470.5], ["1,470.50", 1470.5], ["1.470,50", 1470.5], ["25,5", 25.5], ["0,125", 0.125], ["12.345", 12.345],
    ["1,234,567", 1234567], ["1,470", null], ["50 kg", null], ["", null], ["abc", null],
  ])("interpreta %s como %s", (input, expected) => {
    expect(parseQuantity(input)).toBe(expected);
  });
});

describe("otros módulos", () => {
  it("lista cuadres con productos y abre una ronda con conteos", async () => {
    await request(app).post("/cuadre").set(as("supervisor")).send({
      warehouse: "Q1", cuadreDate: "2026-12-28", responsible: "x",
      items: ["1", "2"].map(n => ({ type: "Q", code: `000${n}-0001`, productDescription: "x", unit: "KG", systemBalance: 1, physicalCount: 1 })),
    }).expect(201);
    const cuadres = await request(app).get("/cuadre?warehouse=Q1").set(as("operator"));
    expect(cuadres.status).toBe(200);
    expect(cuadres.body[0].items[0].lastConsumptionDate).toBe("2026-12-01");

    await rows("insert into inventory_rounds(id,warehouse,round_number,status) values ('r1','Q1',3,'active')");
    await count("p1", [{ weight: "10", tare: "1" }]);
    const round = await request(app).get("/rounds/r1").set(as("operator"));
    expect(round.body.round.roundNumber).toBe(3);
    expect(round.body.records[0]).toMatchObject({ productId: "p1", physicalCount: 9, boxes: [{ boxNumber: 1 }] });
  });

  it("usa la fecha de Perú aunque en UTC ya sea mañana", () => {
    expect(todayPeru(new Date("2026-12-29T01:00:00Z"))).toBe("2026-12-28");
    expect(isIsoDate("2026-02-30")).toBe(false);
  });
});
