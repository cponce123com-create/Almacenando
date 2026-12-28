import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast, user } = vi.hoisted(() => ({ toast: vi.fn(), user: { role: "admin" } }));
vi.mock("@/components/layout/AppLayout", () => ({ AppLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user }), getAuthHeaders: () => ({}), refreshAccessToken: async () => false }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import InventoryPage from "@/pages/modules/inventory";

const product = { id: "p1", code: "0500-0001", name: "Soda", unit: "KG", warehouse: "Q1", type: "Q" };
const record = {
  id: "r1", warehouse: "Q1", productId: "p1", recordDate: "2026-12-10", previousBalance: 1000, inputs: 0, outputs: 0,
  finalBalance: 50, physicalCount: 50, registeredBy: "u", createdAt: "", boxes: [],
  countGroup: { total: 50, parts: 1, systemBalance: 1000, difference: -950 },
};
const noParts = { cycle: { id: "c", name: "Dic" }, parts: [], total: 0, systemBalance: 1000, balanceDate: "2026-12-01", needsRecount: false };

let sent: FormData[];
function renderPage({ records = [] as unknown[], productCount = noParts as unknown, onSave = (): Response => json({ id: "n" }) } = {}) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" || init?.method === "PUT") { sent.push(init.body as FormData); return onSave(); }
    if (url.includes("product-count")) return json(productCount);
    if (url.includes("/api/products")) return json({ data: [product], total: 1 });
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
const saveButton = () => screen.findByRole("button", { name: "Guardar Registro" });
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
    expect(sessionStorage).toHaveLength(0);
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
    fireEvent.click(screen.getByRole("button", { name: /Agregar caja/ }));
    [10, 20, 30].forEach((w, i) => typeWeight(String(w), i));
    expect(screen.getByText("60.000 KG")).toBeInTheDocument();
  });

  it("recupera pesos y tara después de refrescar, y Cancelar descarta el borrador", async () => {
    openFor(); renderPage(); await saveButton();
    typeWeight("210");
    fireEvent.change(screen.getAllByDisplayValue("Tara")[0]!, { target: { value: "10" } });
    const before = JSON.parse(sessionStorage.getItem("inventory_draft")!);
    cleanup(); renderPage();
    expect(await screen.findByText("200.000 KG")).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem("inventory_draft")!).requestId).toBe(before.requestId);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(sessionStorage).toHaveLength(0));
  });

  it("suma a lo ya contado y permite recontar desde cero", async () => {
    openFor();
    renderPage({ productCount: { ...noParts, total: 470, parts: [{ id: "a", recordDate: "2026-12-28", physicalCount: 470, location: null, countedBy: "Luis" }] } });
    await screen.findByText(/Ya contado en este ciclo: 470.000 KG/);
    typeWeight("530");
    expect(await screen.findByText(/El físico coincide con el sistema/)).toBeInTheDocument();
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
});
