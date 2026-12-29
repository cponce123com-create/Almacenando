import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast, user } = vi.hoisted(() => ({ toast: vi.fn(), user: { role: "admin" } }));
vi.mock("@/components/layout/AppLayout", () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user }), getAuthHeaders: () => ({}), refreshAccessToken: async () => false }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import InventoryPage from "@/pages/modules/inventory";

const colorant = { id: "p2", code: "0250-0001", name: "Rojo", unit: "KG", warehouse: "Q1", type: "Q" };
const product = { id: "p1", code: "0500-0001", name: "Soda", unit: "KG", warehouse: "Q1", type: "Q" };
const record = {
  id: "r1", warehouse: "Q1", productId: "p1", recordDate: "2026-12-10", previousBalance: 1000, inputs: 0, outputs: 0,
  finalBalance: 50, physicalCount: 50, registeredBy: "u", createdAt: "", boxes: [],
  countGroup: { total: 50, parts: 1, systemBalance: 1000, difference: -950 },
};
const place = (id: string, shelf: string) => ({
  id, warehouse: "Q1", zone: "COLORANTES", rack: "RACK 1", shelf, position: null, type: "shelf", parentLocationId: "rack-1", isActive: true,
});
const locations = [place("n10", "Nivel 10"), place("n1", "Nivel 1"), place("n2", "Nivel 2")];
const emptyContext = { cycle: { id: "c", name: "Dic", totalProducts: 2, countedProducts: 0 }, products: [], locations: [] };
const noParts = { cycle: { id: "c", name: "Dic" }, parts: [], total: 0, systemBalance: 1000, balanceDate: "2026-12-01", needsRecount: false };

let sent: FormData[];
function renderPage({ records = [] as unknown[], cycleProducts = null as unknown[] | null, productCount = noParts as unknown, context = emptyContext as unknown, onSave = (): Response => json({ id: "n", physicalCount: 210 }) } = {}) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" || init?.method === "PUT") { sent.push(init.body as FormData); return onSave(); }
    if (url.includes("/api/inventory-cycles/active")) return json(cycleProducts ? { id: "c" } : null);
    if (url.includes("/progress")) return json({ products: cycleProducts });
    if (url.includes("product-count")) return json(productCount);
    if (url.includes("count-context")) return json(context);
    if (url.includes("/api/locations")) return json({ data: locations, total: 3 });
    if (url.includes("/api/products")) return json({ data: [product, colorant], total: 2 });
    if (url.includes("/api/inventory/stats")) return json({ totalProducts: 1, withoutRecords: 0, exact: 0, withDifference: 0, surplus: 0, shortage: 0 });
    if (url.includes("/api/inventory")) return json({ data: records, total: records.length });
    if (url.includes("/api/balances/latest")) return json([{ warehouse: "Q1", type: "Q", code: product.code, quantity: 1000 }]);
    if (url.includes("/api/rounds")) return json(null);
    return json({ data: [], total: 0 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retryDelay: 1 } } });
  return render(<QueryClientProvider client={client}><InventoryPage /></QueryClientProvider>);
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const openFor = (path = "/inventory?productId=p1") => window.history.replaceState({}, "", path);
const saveButton = () => screen.findByRole("button", { name: "Guardar y cerrar" });
const typeWeight = (value: string, index = 0) => fireEvent.change(screen.getAllByPlaceholderText("0.00")[index]!, { target: { value } });

beforeEach(() => {
  cleanup(); sessionStorage.clear(); toast.mockClear(); user.role = "admin"; openFor("/inventory");
});

describe("Toma de Inventario", () => {
  it("edita un conteo sin cajas sin romper la pantalla", async () => {
    renderPage({ records: [record] });
    fireEvent.click(await screen.findByLabelText(/Editar conteo de/));
    expect(await screen.findByLabelText("Conteo físico manual")).toHaveValue(50);
    // Editar no deja un borrador que luego reaparezca como registro nuevo.
    expect(sessionStorage.getItem("inventory_draft")).toBeNull();
  });

  it("no permite guardar sin peso; cero exige marcar Sin stock", async () => {
    openFor(); renderPage();
    expect(await saveButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /Sin stock/ }));
    fireEvent.click(await saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.get("confirmZero")).toBe("true");
  });

  it("permite más de dos cajas en un registro nuevo", async () => {
    openFor(); renderPage(); await saveButton();
    typeWeight("10");
    fireEvent.click(screen.getByRole("button", { name: /Agregar caja/ }));
    typeWeight("20", 1);
    // Enter también agrega la siguiente y deja el cursor en ella.
    fireEvent.keyDown(screen.getByLabelText("Peso de la caja 2"), { key: "Enter" });
    expect(screen.getByLabelText("Peso de la caja 3")).toHaveFocus(); // sin esperar: el salto es inmediato
    typeWeight("30", 2);
    expect(screen.getByText("60.000 KG")).toBeInTheDocument();
    expect(screen.getByText("3 cajas")).toBeInTheDocument();
  });

  it("recupera pesos y tara después de refrescar, y Cancelar descarta el borrador", async () => {
    openFor(); renderPage(); await saveButton();
    typeWeight("210");
    fireEvent.change(screen.getByLabelText("Tara de la caja 1"), { target: { value: "10" } });
    const before = JSON.parse(sessionStorage.getItem("inventory_draft")!);
    cleanup(); renderPage();
    expect(await screen.findByText("200.000 KG")).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem("inventory_draft")!).requestId).toBe(before.requestId);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    fireEvent.click(await screen.findByRole("button", { name: "Descartar" }));
    await waitFor(() => expect(sessionStorage.getItem("inventory_draft")).toBeNull());
  });

  it("suma a lo ya contado y permite recontar desde cero", async () => {
    openFor();
    renderPage({ productCount: { ...noParts, total: 470, parts: [{ id: "a", recordDate: "2026-12-28", physicalCount: 470, location: null, countedBy: "Luis" }] } });
    await screen.findByText(/Ya contado en este ciclo: 470.000 KG/);
    typeWeight("530");
    expect(await screen.findByText(/Coincide con el sistema/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /Recontar desde cero/ }));
    expect(await screen.findByText("-470.000")).toBeInTheDocument();
    fireEvent.click(await saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.get("countMode")).toBe("replace");
  });

  it("al cortarse la red reintenta con el mismo identificador y conserva el formulario", async () => {
    openFor(); renderPage({ onSave: () => { throw new TypeError("Failed to fetch"); } }); await saveButton();
    typeWeight("210");
    fireEvent.click(await saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("No hay conexión");
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map(fd => fd.get("clientRequestId"))).size).toBe(1);
    expect(screen.getByText("210.000 KG")).toBeInTheDocument();
  });

  it("no reintenta cuando el servidor rechaza el conteo", async () => {
    openFor(); renderPage({ onSave: () => json({ error: "Dato inválido" }, 400) }); await saveButton();
    typeWeight("210");
    fireEvent.click(await saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Dato inválido");
    expect(sent).toHaveLength(1);
  });

  it("avisa si alguna foto no se guardó", async () => {
    openFor(); renderPage({ onSave: () => json({ id: "n", photoWarnings: 2 }) }); await saveButton();
    typeWeight("210");
    fireEvent.click(await saveButton());
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "2 fotos no se guardaron" })));
  });

  it("un operador no puede cambiar el saldo del sistema", async () => {
    user.role = "operator";
    renderPage({ records: [record] });
    fireEvent.click(await screen.findByLabelText(/Editar conteo de/));
    await screen.findByLabelText("Conteo físico manual");
    expect(screen.queryByLabelText("Saldo sistema usado")).toBeNull();
  });

  it("sale sin tara por defecto, también en colorantes, y ofrece la de 1.8 kg", async () => {
    openFor("/inventory?productId=p2"); renderPage(); await saveButton();
    expect(screen.getByLabelText("Tara de la caja 1")).toHaveValue("0");
    typeWeight("20");
    expect(screen.getByText("20.000 KG")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /aplicar tara de 1.8 kg/ }));
    expect(screen.getByText("18.200 KG")).toBeInTheDocument();
  });

  it("agrega varias cajas iguales con la tara de la última", async () => {
    openFor(); renderPage(); await saveButton();
    fireEvent.change(screen.getByLabelText("Tara de la caja 1"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: /Varias iguales/ }));
    fireEvent.change(screen.getByLabelText("Cantidad"), { target: { value: "51" } });
    fireEvent.change(screen.getByLabelText("Peso de cada una"), { target: { value: "25" } });
    expect(screen.getByRole("button", { name: "Agregar" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Cantidad"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Agregar" }));
    expect(screen.getByText("460.000 KG")).toBeInTheDocument();
    expect(screen.getByText("20 cajas")).toBeInTheDocument();
  });

  it("marca las ubicaciones usadas y propone la última y la que sigue", async () => {
    openFor();
    renderPage({ context: { ...emptyContext, products: [{ productId: "p2", total: 5 }], locations: [
      { locationId: "n1", label: "COLORANTES / RACK 1 / Nivel 1 · Nivel", products: 3, countedAt: "", countedBy: "Luis" },
    ] } });
    await saveButton();
    fireEvent.focus(screen.getByRole("combobox", { name: "Ubicación" }));
    expect(await screen.findByText("1 de 3 ubicaciones con conteo")).toBeInTheDocument();
    const list = within(screen.getByRole("listbox"));
    const options = list.getAllByRole("option");
    expect(options.map(o => o.textContent)).toEqual([
      expect.stringMatching(/Nivel 1 · Nivel.*Última.*3 productos/), expect.stringMatching(/Nivel 2/), expect.stringMatching(/Nivel 10/),
    ]);
    fireEvent.change(screen.getByRole("combobox", { name: "Ubicación" }), { target: { value: "nivel10" } });
    expect(list.getAllByRole("option")[0]).toHaveTextContent("Nivel 10");
    fireEvent.change(screen.getByRole("combobox", { name: "Ubicación" }), { target: { value: "" } });
    fireEvent.click(screen.getByLabelText("Solo sin usar"));
    expect(list.getAllByRole("option")).toHaveLength(2);
    fireEvent.pointerDown(document.body);
    fireEvent.click(screen.getByRole("button", { name: /Sigue:.*Nivel 2/ }));
    expect(screen.getByRole("combobox", { name: "Ubicación" })).toHaveValue("COLORANTES / RACK 1 / Nivel 2 · Nivel");
  });

  it("acepta una ubicación escrita a mano", async () => {
    openFor(); renderPage(); await saveButton();
    const field = screen.getByRole("combobox", { name: "Ubicación" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "Pasillo 3" } });
    fireEvent.keyDown(field, { key: "Enter" });
    typeWeight("5");
    fireEvent.click(await saveButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect([sent[0]!.get("location"), sent[0]!.get("locationId")]).toEqual(["Pasillo 3", ""]);
  });

  it("guardar y contar otro conserva la ubicación y deja lista la búsqueda", async () => {
    openFor(); renderPage(); await saveButton();
    const field = screen.getByRole("combobox", { name: "Ubicación" });
    fireEvent.focus(field);
    fireEvent.click(screen.getByRole("option", { name: /Nivel 2/ }));
    typeWeight("210");
    fireEvent.click(screen.getByRole("button", { name: "Guardar y contar otro" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Guardado: Soda, 210.000 KG");
    const search = screen.getByRole("combobox", { name: "Producto" });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: "rojo" } });
    fireEvent.keyDown(search, { key: "Enter" });
    typeWeight("8");
    fireEvent.click(screen.getByRole("button", { name: "Guardar y contar otro" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(fd => [fd.get("productId"), fd.get("locationId")])).toEqual([["p1", "n2"], ["p2", "n2"]]);
    expect(sent[0]!.get("clientRequestId")).not.toBe(sent[1]!.get("clientRequestId"));
  });

  describe("registro de conteos", () => {
    const at = (id: string, productId: string, createdAt: string, physicalCount: number, extra = {}) => ({
      ...record, id, productId, createdAt, recordDate: createdAt.slice(0, 10), physicalCount,
      countGroup: { total: physicalCount, parts: 1, systemBalance: 1000, difference: physicalCount - 1000 }, ...extra,
    });
    // Llegan desordenados: el último guardado es el colorante "b".
    const log = [at("a", "p1", "2026-12-28T15:00:00Z", 700), at("b", "p2", "2026-12-29T15:00:00Z", 300), at("c", "p1", "2026-12-27T15:00:00Z", 900)];
    const weights = () => screen.getAllByRole("button", { name: /^Editar conteo de/ }).map(b => b.getAttribute("aria-label")!.replace(/Editar conteo de (.*) del .*-(\d+)$/, "$1 $2"));

    it("lo último contado sale arriba y cada columna se ordena", async () => {
      renderPage({ records: log });
      await screen.findByLabelText(/Editar conteo de Rojo/);
      expect(weights()).toEqual(["Rojo 29", "Soda 28", "Soda 27"]);
      fireEvent.click(screen.getByRole("button", { name: "Físico" }));
      expect(weights()).toEqual(["Rojo 29", "Soda 28", "Soda 27"]); // 300, 700, 900
      fireEvent.click(screen.getByRole("button", { name: "Físico" }));
      expect(weights()).toEqual(["Soda 27", "Soda 28", "Rojo 29"]);
      fireEvent.click(screen.getByRole("button", { name: "Volver a lo último arriba" }));
      expect(weights()[0]).toBe("Rojo 29");
    });

    it("separa colorantes de auxiliares y busca", async () => {
      renderPage({ records: log });
      await screen.findByLabelText(/Editar conteo de Rojo/);
      fireEvent.click(screen.getByRole("button", { name: "Filtrar Categoría" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Auxiliar" }));
      fireEvent.click(screen.getByRole("button", { name: "Listo" }));
      expect(weights()).toEqual(["Rojo 29"]);
      expect(screen.getByRole("status")).toHaveTextContent("1 de 3 registros");
      fireEvent.click(screen.getByRole("button", { name: "Quitar filtros" }));
      fireEvent.change(screen.getByLabelText("Buscar en el registro"), { target: { value: "soda" } });
      expect(weights()).toHaveLength(2);
    });

    it("con un ciclo abierto muestra los pendientes y permite contarlos", async () => {
      const cycleProduct = { id: "x", productId: "p1", status: "pending", difference: null, physicalCount: null, countedAt: null, countedDate: null, countParts: 0, priority: 1, code: "0500-0001", productName: "Soda", unit: "KG", category: "Auxiliar", currentQuantity: 1000, currentUltimoConsumo: null };
      renderPage({ records: log, cycleProducts: [cycleProduct, { ...cycleProduct, id: "y", productId: "p2", status: "counted", difference: 0, physicalCount: 1000, productName: "Rojo" }] });
      fireEvent.click(await screen.findByRole("button", { name: /Pendientes\s*1 por contar/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Contar Soda" }));
      expect(await saveButton()).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Contar Rojo" })).toBeNull();
    });

    it("señala los saldos que cambiaron y al abrir uno permite actualizarlo", async () => {
      const balanceChange = { quantity: 695.5, balanceDate: "2026-12-29", ultimoConsumo: "2026-12-29", consumptionAlert: true };
      const changed = at("a", "p1", "2026-12-28T15:00:00Z", 700, { previousBalance: 700, balanceChange, countGroup: { total: 700, parts: 1, systemBalance: 700, difference: 0 } });
      const records: unknown[] = [changed, log[1], log[2]];
      renderPage({ records, onSave: () => {
        records[0] = { ...changed, previousBalance: 695.5, balanceChange: null, countGroup: { total: 700, parts: 1, systemBalance: 695.5, difference: 4.5 } };
        return json({ previousBalance: 695.5, balanceDate: "2026-12-29", difference: 4.5 });
      } });
      expect(await screen.findByText(/1 producto contado cambió de saldo en NOW/)).toBeInTheDocument();
      expect(screen.getByText("Saldo cambió: 700.00 → 695.50")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Ver cuáles" }));
      expect(weights()).toEqual(["Soda 28"]);

      fireEvent.click(screen.getByLabelText(/Editar conteo de Soda/));
      const panel = await screen.findByRole("region", { name: "Cambio de saldo" });
      expect(within(panel).getByRole("row", { name: "Diferencia 0 +4.50" })).toBeInTheDocument();
      fireEvent.click(within(panel).getByRole("button", { name: "Actualizar saldo a 695.50 KG" }));
      // El formulario sigue abierto, con el saldo nuevo y sin el aviso.
      await waitFor(() => expect(screen.queryByRole("region", { name: "Cambio de saldo" })).toBeNull());
      expect(screen.getByLabelText("Saldo sistema usado")).toHaveValue(695.5);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ description: "Nuevo saldo: 695.50 KG. Diferencia: +4.50 KG." }));
      const [url] = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST")!;
      expect(url).toBe("/api/inventory/a/refresh-balance");
    });

    it("un operador ve el cambio de saldo, pero no lo actualiza", async () => {
      user.role = "operator";
      renderPage({ records: [{ ...log[0], balanceChange: { quantity: 690, balanceDate: null, ultimoConsumo: null, consumptionAlert: false } }] });
      fireEvent.click(await screen.findByLabelText(/Editar conteo de Soda/));
      const panel = await screen.findByRole("region", { name: "Cambio de saldo" });
      expect(within(panel).queryByRole("button")).toBeNull();
      expect(within(panel).getByText(/supervisor o administrador/)).toBeInTheDocument();
    });

    it("quien solo consulta no puede contar, editar ni borrar", async () => {
      user.role = "readonly";
      renderPage({ records: log });
      expect(await screen.findAllByText("Soda")).toHaveLength(2);
      expect(screen.queryByRole("button", { name: /Editar conteo|Eliminar registro/ })).toBeNull();
    });
  });
});
