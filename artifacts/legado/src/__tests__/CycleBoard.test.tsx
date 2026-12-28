import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CycleBoard, ProductDetailDialog, laneOf, type CycleProduct } from "@/pages/modules/inventory-cycle-board";

const base: CycleProduct = {
  id: "", cycleId: "c", productId: "", initialQuantity: 100, finalQuantity: null, initialUltimoConsumo: null, finalUltimoConsumo: null,
  status: "pending", countedDate: null, physicalCount: null, countedBy: null, difference: null, notes: null, inventoryRecordId: null,
  priority: 0, countParts: 0, code: "", productName: "", unit: "KG", warehouse: "Q1", location: null,
  currentQuantity: 100, currentBalanceDate: null, currentUltimoConsumo: "2026-12-01",
};
const make = (id: string, change: Partial<CycleProduct>): CycleProduct => ({ ...base, id, productId: id, code: `0500-000${id}`, productName: `Producto ${id}`, ...change });
const counted = (difference: number): Partial<CycleProduct> => ({ status: "counted", physicalCount: 100 + difference, difference, countedDate: "2026-12-20", countParts: 1 });
const products = [
  make("1", { priority: 10, location: "A01-N10", currentUltimoConsumo: "2020-01-01" }),
  make("2", { priority: 90, location: "A01-N2", currentUltimoConsumo: "2013-01-01" }),
  make("3", counted(0)),
  make("4", counted(-5)),
  make("5", counted(20)),
  make("6", { ...counted(0), status: "consumption_alert", currentQuantity: 80 }),
];
const handlers = { onCount: vi.fn(), onOpen: vi.fn(), onExportPdf: vi.fn() };
const show = (list = products) => render(<CycleBoard products={list} {...handlers} />);
const names = () => within(screen.getByRole("region", { name: "Productos del ciclo" })).getAllByRole("button", { name: /^Ver detalle/ })
  .map(row => row.getAttribute("aria-label")!.replace("Ver detalle de Producto ", ""));
const card = (name: RegExp) => screen.getByRole("button", { name });

beforeEach(() => { cleanup(); sessionStorage.clear(); vi.clearAllMocks(); });

describe("Tablero del conteo cíclico", () => {
  it("resume el avance y separa lo que hay que recontar de lo contado", () => {
    show();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByText(/quedan 2 por contar y 1 por recontar/)).toBeInTheDocument();
    expect(laneOf({ status: "verified", difference: -5 })).toBe("difference");
    expect(card(/^Por contar/)).toHaveAttribute("aria-pressed", "true");
  });

  it("ordena lo pendiente por prioridad y lo descuadrado por mayor diferencia", () => {
    show();
    expect(names()).toEqual(["2", "1"]);
    fireEvent.click(card(/^Por cuadrar/));
    expect(names()).toEqual(["5", "4"]);
    expect(screen.queryByLabelText("Tiempo sin consumo")).toBeNull();
  });

  it("agrupa por ubicación en orden de recorrido", () => {
    show();
    fireEvent.change(screen.getByLabelText("Ordenar por"), { target: { value: "location" } });
    expect(screen.getAllByRole("heading").map(h => h.textContent)).toEqual(["A01-N2 1", "A01-N10 1"]);
  });

  it("busca, filtra por antigüedad y envía al PDF solo lo visible", () => {
    show();
    fireEvent.change(screen.getByLabelText("Tiempo sin consumo"), { target: { value: "12+" } });
    fireEvent.click(screen.getByRole("button", { name: /Hoja PDF/ }));
    expect(handlers.onExportPdf).toHaveBeenCalledWith([expect.objectContaining({ id: "1" })], "Más de 12 meses");
    fireEvent.change(screen.getByLabelText("Buscar producto"), { target: { value: "nada" } });
    fireEvent.click(screen.getByRole("button", { name: "Quitar filtros" }));
    expect(names()).toHaveLength(2);
  });

  it("muestra el saldo contra el que se contó, no el actual de NOW", () => {
    show(); fireEvent.click(card(/^Recontar 1/));
    expect(screen.getByText(/NOW ahora: 80.00 KG/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Recontar Producto 6" }));
    expect(handlers.onCount).toHaveBeenCalledWith(expect.objectContaining({ id: "6" }));
  });

  it("recuerda la vista al volver de contar", () => {
    show(); fireEvent.click(card(/^Todos/)); cleanup(); show();
    expect(names()).toHaveLength(6);
    expect(screen.getAllByRole("heading").map(h => h.textContent)).toEqual(["Por contar 2", "Recontar 1", "Por cuadrar 2", "Cuadrados 1"]);
  });

  it("si ya no hay pendientes abre lo siguiente por resolver", () => {
    show(products.slice(2, 5));
    expect(card(/^Por cuadrar/)).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("todo contado", { exact: false })).toBeInTheDocument();
  });

  it("solo ofrece verificar a quien puede y sobre un conteo sin verificar", () => {
    const props = { verifying: false, onVerify: vi.fn(), onCount: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<ProductDetailDialog product={products[3]!} canVerify {...props} />);
    expect(screen.getByRole("button", { name: "Marcar verificado" })).toBeInTheDocument();
    rerender(<ProductDetailDialog product={products[3]!} canVerify={false} {...props} />);
    expect(screen.queryByRole("button", { name: "Marcar verificado" })).toBeNull();
    rerender(<ProductDetailDialog product={products[5]!} canVerify {...props} />);
    expect(screen.queryByRole("button", { name: "Marcar verificado" })).toBeNull();
  });
});
