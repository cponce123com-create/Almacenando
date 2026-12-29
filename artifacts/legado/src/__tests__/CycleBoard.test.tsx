import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CycleBoard, ProductDetailDialog, laneOf, type CycleProduct } from "@/pages/modules/inventory-cycle-board";

const base: CycleProduct = {
  id: "", cycleId: "c", productId: "", initialQuantity: 100, finalQuantity: null, initialUltimoConsumo: null, finalUltimoConsumo: null,
  status: "pending", countedDate: null, physicalCount: null, countedBy: null, difference: null, notes: null, inventoryRecordId: null,
  priority: 0, countParts: 0, code: "", productName: "", unit: "KG", warehouse: "Q1", category: "Auxiliar", location: null,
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
  });

  it("ordena por cualquier columna con clic en el título: sube, baja y vuelve al sugerido", () => {
    show();
    const title = screen.getByRole("button", { name: "Ubicación" });
    fireEvent.click(title);
    expect(names()).toEqual(["2", "1"]); // N2 antes que N10
    expect(screen.getByRole("columnheader", { name: /Ubicación/ })).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(title);
    expect(names()).toEqual(["1", "2"]);
    fireEvent.click(title);
    expect(names()).toEqual(["2", "1"]);
    expect(screen.getByRole("columnheader", { name: /Ubicación/ })).toHaveAttribute("aria-sort", "none");
  });

  it("ordena números con su signo y deja los vacíos al final en ambos sentidos", () => {
    show(); fireEvent.click(card(/^Todos/));
    const title = screen.getByRole("button", { name: "Diferencia" });
    fireEvent.click(title);
    expect(names()).toEqual(["4", "6", "3", "5", "2", "1"]);
    fireEvent.click(title);
    expect(names()).toEqual(["5", "6", "3", "4", "2", "1"]);
  });

  it("filtra marcando valores, muestra cuántos quedan y se puede quitar", () => {
    show(); fireEvent.click(card(/^Todos/));
    fireEvent.click(screen.getByRole("button", { name: "Filtrar Estado" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "(Seleccionar todo)" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Por cuadrar" }));
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    expect(names()).toEqual(["5", "4"]);
    expect(screen.getByRole("status")).toHaveTextContent("2 de 6 productos");
    // Las opciones de otra columna salen de lo que ya está filtrado
    fireEvent.click(screen.getByRole("button", { name: "Filtrar Diferencia" }));
    expect(screen.queryByRole("checkbox", { name: "Sin diferencia" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Sobra" }));
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    expect(names()).toEqual(["4"]);
    fireEvent.click(screen.getByRole("button", { name: "Quitar filtros" }));
    expect(names()).toHaveLength(6);
  });

  it("no deja la tabla vacía por desmarcar todo", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Filtrar Ubicación" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "(Seleccionar todo)" }));
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    expect(names()).toHaveLength(2);
  });

  it("filtra cantidades entre un mínimo y un máximo", () => {
    show(); fireEvent.click(card(/^Todos/));
    fireEvent.click(screen.getByRole("button", { name: "Filtrar Físico" }));
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "96" } });
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "110" } });
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    expect(names()).toEqual(["6", "3"]);
  });

  it("envía al PDF lo visible y en el mismo orden", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Código" }));
    fireEvent.click(screen.getByRole("button", { name: /Hoja PDF/ }));
    expect(handlers.onExportPdf.mock.lastCall![0].map((p: CycleProduct) => p.id)).toEqual(["1", "2"]);
    fireEvent.click(screen.getByRole("button", { name: "Filtrar Último consumo" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Sin fecha" }));
    fireEvent.click(screen.getByRole("button", { name: "Listo" }));
    fireEvent.click(screen.getByRole("button", { name: /Hoja PDF/ }));
    expect(handlers.onExportPdf).toHaveBeenLastCalledWith([expect.objectContaining({ id: "1" })], "Último consumo: Más de 12 meses");
  });

  it("elegir Colorantes acota avance, tarjetas y lista, y se recuerda", () => {
    const mixed = products.map(p => ({ ...p, category: ["1", "3", "4"].includes(p.id) ? "Colorante" as const : "Auxiliar" as const }));
    show(mixed);
    fireEvent.click(screen.getByRole("button", { name: "Colorantes: 2 de 3 contados" }));
    expect(screen.getByText(/de 3 colorantes contados/)).toBeInTheDocument();
    expect(names()).toEqual(["1"]);
    expect(card(/^Recontar 0/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Hoja PDF/ }));
    expect(handlers.onExportPdf).toHaveBeenLastCalledWith([expect.objectContaining({ id: "1" })], "Colorantes");
    cleanup(); show(mixed.filter(p => p.id !== "1")); fireEvent.click(card(/^Por contar/));
    expect(screen.getByText("No queda ningún colorante por contar.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Todo:/ }));
    expect(names()).toEqual(["2"]);
  });

  it("la categoría también es una columna con filtro, y no aparece el selector si solo hay una", () => {
    show();
    expect(screen.getByRole("columnheader", { name: /Categoría/ })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Categoría" })).toBeNull();
  });

  it("abre el detalle una sola vez y Contar no lo abre", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Ver detalle de Producto 1" }));
    expect(handlers.onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Contar Producto 1" }));
    expect(handlers.onOpen).toHaveBeenCalledTimes(1);
  });

  it("muestra el saldo contra el que se contó, no el actual de NOW", () => {
    show(); fireEvent.click(card(/^Recontar 1/));
    expect(screen.getByText(/NOW ahora: 80.00 KG/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Recontar Producto 6" }));
    expect(handlers.onCount).toHaveBeenCalledWith(expect.objectContaining({ id: "6" }));
  });

  it("recuerda la vista al volver de contar", () => {
    show(); fireEvent.click(card(/^Todos/)); fireEvent.click(screen.getByRole("button", { name: "Código" })); cleanup(); show();
    expect(names()).toEqual(["1", "2", "3", "4", "5", "6"]);
    fireEvent.click(screen.getByRole("button", { name: "Volver al orden sugerido" }));
    expect(names()).toEqual(["2", "1", "6", "5", "4", "3"]);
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
