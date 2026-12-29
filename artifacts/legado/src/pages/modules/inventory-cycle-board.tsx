/**
 * inventory-cycle-board.tsx — avance y lista de productos del conteo cíclico.
 * Las tarjetas de estado son a la vez el resumen y el filtro de la lista.
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, FileText, PackageX, Search, Target, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AGES, ageRange, consumptionAge, daysSinceConsumption } from "@/lib/consumption";
import { momentLabel, todayPeru } from "@/lib/date";
import { BalanceChangePanel } from "./inventory-balance-change";
import { ColumnHeaders } from "@/components/ColumnHeader";
import { EMPTY_VIEW, collator, describeFilters, filterRows, isActive, normalize, sortRows, type Column, type TableView } from "@/lib/table-view";

export type Category = "Colorante" | "Auxiliar";

export interface CycleProduct {
  id: string; cycleId: string; productId: string;
  initialQuantity: number | null; finalQuantity: number | null;
  initialUltimoConsumo: string | null; finalUltimoConsumo: string | null;
  status: string; countedDate: string | null; physicalCount: number | null;
  countedBy: string | null; difference: number | null; notes: string | null;
  inventoryRecordId: string | null; priority: number;
  /** Pesajes que suman el conteo físico. */
  countParts: number;
  /** Momento del último pesaje. */
  countedAt: string | null;
  code: string; productName: string; unit: string;
  warehouse: string; location?: string | null;
  /** Colorante o auxiliar, según el maestro o el código. */
  category: Category;
  currentQuantity: number | null; currentBalanceDate: string | null; currentUltimoConsumo: string | null;
}

// ── Estados ───────────────────────────────────────────────────────────────────

export type Lane = "pending" | "difference" | "recount" | "balanced" | "skipped";
/** `moved`: contados cuyo saldo de NOW cambió después. */
type View = Lane | "moved" | "all";

const LANES: Record<Lane, { title: string; dot: string; empty: string }> = {
  pending: { title: "Por contar", dot: "bg-slate-300", empty: "No queda ningún producto por contar." },
  recount: { title: "Recontar", dot: "bg-amber-500", empty: "Ningún producto tuvo consumo después de contarse." },
  difference: { title: "Por cuadrar", dot: "bg-rose-500", empty: "Ningún conteo tiene diferencia con el sistema." },
  balanced: { title: "Cuadrados", dot: "bg-emerald-500", empty: "Todavía no hay conteos que coincidan con el sistema." },
  skipped: { title: "Omitidos", dot: "bg-slate-500", empty: "No hay productos omitidos." },
};
const LANE_ORDER: Lane[] = ["pending", "recount", "difference", "balanced", "skipped"];

export function laneOf(p: Pick<CycleProduct, "status" | "difference">): Lane {
  if (p.status === "consumption_alert") return "recount";
  if (p.status === "skipped") return "skipped";
  if (p.status === "counted" || p.status === "verified") return p.difference !== null && Math.abs(p.difference) < 0.01 ? "balanced" : "difference";
  return "pending";
}

const isDone = (p: CycleProduct) => { const lane = laneOf(p); return lane === "balanced" || lane === "difference"; };

const CATEGORY_NOUNS: Record<Category, { title: string; one: string; many: string }> = {
  Colorante: { title: "Colorantes", one: "colorante", many: "colorantes" },
  Auxiliar: { title: "Auxiliares", one: "auxiliar", many: "auxiliares" },
};

const nounOf = (category: Category | null) => category ? CATEGORY_NOUNS[category] : { one: "producto", many: "productos" };

// ── Cantidades ────────────────────────────────────────────────────────────────

const fmt = (value: number | null) => value === null ? "—" : value.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const signed = (value: number) => `${value > 0 ? "+" : ""}${fmt(value)}`;
/** Saldo contra el que se comparó el conteo (el de NOW puede haber cambiado después). */
const systemAtCount = (p: CycleProduct) => p.physicalCount !== null && p.difference !== null ? Number((p.physicalCount - p.difference).toFixed(3)) : null;
/** Contado y sin alerta de consumo, pero NOW ya no tiene el saldo contra el que se comparó. */
function balanceMoved(p: CycleProduct): "matches" | "changed" | null {
  const system = systemAtCount(p);
  if (!isDone(p) || p.currentQuantity === null || system === null || Math.abs(p.currentQuantity - system) < 0.0005) return null;
  // Si NOW llegó justo a lo contado, el ajuste ya se hizo.
  return Math.abs(p.currentQuantity - p.physicalCount!) < 0.01 ? "matches" : "changed";
}
const differenceColor = (value: number | null) => value === null ? "text-slate-500" : Math.abs(value) < 0.01 ? "text-emerald-700" : value > 0 ? "text-blue-700" : "text-rose-700";

// ── Columnas ──────────────────────────────────────────────────────────────────

const AZ: [string, string] = ["Ordenar de A a Z", "Ordenar de Z a A"];
const LOW_HIGH: [string, string] = ["Ordenar de menor a mayor", "Ordenar de mayor a menor"];
const OLD_NEW: [string, string] = ["Más antiguo primero", "Más reciente primero"];
const isUncounted = (lane: View) => lane === "pending" || lane === "skipped";

const COLUMNS = {
  code: { id: "code", title: "Código", value: p => p.code, facet: p => p.code, sortLabels: AZ, className: "lg:w-[6.25rem]" },
  name: { id: "name", title: "Producto", value: p => p.productName, facet: p => p.productName, sortLabels: AZ },
  category: { id: "category", title: "Categoría", value: p => p.category, facet: p => p.category, sortLabels: AZ, className: "lg:w-[7rem]" },
  lane: { id: "lane", title: "Estado", value: p => LANE_ORDER.indexOf(laneOf(p)), facet: p => LANES[laneOf(p)].title, facetOrder: LANE_ORDER.map(lane => LANES[lane].title), sortLabels: ["Por contar primero", "Por contar al final"], className: "lg:w-[7rem]" },
  location: { id: "location", title: "Ubicación", value: p => p.location || null, facet: p => p.location || "Sin ubicación", sortLabels: AZ, className: "lg:w-[7rem]" },
  consumption: { id: "consumption", title: "Último consumo", value: p => daysSinceConsumption(p.currentUltimoConsumo) === null ? null : p.currentUltimoConsumo, facet: p => ageRange(p.currentUltimoConsumo), facetOrder: AGES, sortLabels: OLD_NEW, className: "lg:w-44" },
  counted: { id: "counted", title: "Contado", value: p => p.countedAt ?? p.countedDate, facet: p => p.countedDate ?? "Sin fecha", facetDescending: true, sortLabels: OLD_NEW, className: "lg:w-[7.75rem]" },
  now: { id: "now", title: "Saldo NOW", value: p => p.currentQuantity, range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-36" },
  system: { id: "system", title: "Sistema", value: p => isUncounted(laneOf(p)) ? p.currentQuantity : systemAtCount(p), range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-[7.25rem]" },
  physical: { id: "physical", title: "Físico", value: p => p.physicalCount, range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-[7.25rem]" },
  difference: { id: "difference", title: "Diferencia", value: p => p.difference, facet: differenceKind, facetOrder: ["Falta", "Sobra", "Sin diferencia", "Sin comparar"], sortLabels: ["Faltantes primero", "Sobrantes primero"], align: "right", className: "lg:w-[7.25rem]" },
} satisfies Record<string, Column<CycleProduct>>;

function differenceKind(p: CycleProduct): string {
  if (p.difference === null) return "Sin comparar";
  return Math.abs(p.difference) < 0.01 ? "Sin diferencia" : p.difference < 0 ? "Falta" : "Sobra";
}

/** Con una categoría elegida, su columna sobra y deja más espacio al nombre. */
function columnsOf(view: View, category: Category | null): Column<CycleProduct>[] {
  return allColumns(view).filter(column => category === null || column.id !== "category");
}

function allColumns(view: View): Column<CycleProduct>[] {
  const { code, name, category, lane, location, consumption, counted, now, system, physical, difference } = COLUMNS;
  if (view === "all") return [code, name, category, lane, location, system, physical, difference];
  if (view === "moved") return [code, name, counted, system, { ...now, className: "lg:w-[8rem]" }, physical, difference];
  return isUncounted(view) ? [code, name, category, location, consumption, now] : [code, name, category, location, counted, system, physical, difference];
}

/** Orden sin elegir columna: arriba lo último que se contó; lo pendiente, por tiempo sin consumo. */
function suggested(a: CycleProduct, b: CycleProduct): number {
  return (b.countedAt ?? "").localeCompare(a.countedAt ?? "")
    || LANE_ORDER.indexOf(laneOf(a)) - LANE_ORDER.indexOf(laneOf(b))
    || b.priority - a.priority
    || collator.compare(a.code, b.code);
}

// ── Preferencias de la vista: se conservan al ir a contar y volver ────────────

/** Cada tarjeta es su propia tabla, con su orden y sus filtros. */
interface ViewState { view: View | null; category: Category | null; tables: Partial<Record<View, TableView>> }
const VIEW_KEY = "cycle_board_table";
function loadView(): ViewState {
  const fallback: ViewState = { view: null, category: null, tables: {} };
  try { return { ...fallback, ...JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "{}") }; } catch { return fallback; }
}

// ── Tablero ───────────────────────────────────────────────────────────────────

export function CycleBoard({ products: allProducts, onCount, onOpen, onExportPdf }: {
  products: CycleProduct[];
  onCount: (product: CycleProduct) => void;
  onOpen: (product: CycleProduct) => void;
  /** Recibe los productos pendientes tal como se ven en la lista. */
  onExportPdf: (products: CycleProduct[], selection: string) => void;
}) {
  const [state, setState] = useState(loadView);
  useEffect(() => { try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(state)); } catch { /* sin espacio */ } }, [state]);

  // La categoría elegida acota todo el tablero: avance, tarjetas y lista.
  const { category } = state;
  const products = useMemo(() => category ? allProducts.filter(p => p.category === category) : allProducts, [allProducts, category]);
  const noun = nounOf(category);
  const categories = useMemo(() => ([null, "Colorante", "Auxiliar"] as const).map(value => {
    const rows = value ? allProducts.filter(p => p.category === value) : allProducts;
    return { value, total: rows.length, done: rows.filter(isDone).length };
  }), [allProducts]);

  const byLane = useMemo(() => {
    const result: Record<Lane, CycleProduct[]> = { pending: [], recount: [], difference: [], balanced: [], skipped: [] };
    for (const product of products) result[laneOf(product)].push(product);
    return result;
  }, [products]);

  const moved = useMemo(() => products.filter(p => balanceMoved(p) === "changed"), [products]);
  const last = useMemo(() => products.reduce<CycleProduct | null>((latest, p) => p.countedAt && p.countedAt > (latest?.countedAt ?? "") ? p : latest, null), [products]);

  // Sin elección, se muestra lo primero que tenga trabajo por hacer.
  const chosen = state.view === "moved" && moved.length === 0 ? null : state.view;
  const view: View = chosen ?? LANE_ORDER.find(lane => byLane[lane].length > 0) ?? "pending";
  const total = products.length;
  const counted = byLane.balanced.length + byLane.difference.length;
  const percent = total > 0 ? Math.round((counted / total) * 100) : 0;
  const balanceDate = allProducts.find(p => p.currentBalanceDate)?.currentBalanceDate;
  const countedToday = products.filter(p => p.countedDate === todayPeru() && p.physicalCount !== null).length;
  const remaining = [
    byLane.pending.length > 0 && `${byLane.pending.length} por contar`,
    byLane.recount.length > 0 && `${byLane.recount.length} por recontar`,
  ].filter(Boolean).join(" y ");

  const updateTable = (change: (current: TableView) => TableView) =>
    setState(current => ({ ...current, tables: { ...current.tables, [view]: change(current.tables[view] ?? EMPTY_VIEW) } }));

  const cards: Array<{ view: View; title: string; dot?: string; count: number }> = [
    ...LANE_ORDER.filter(lane => lane !== "skipped" || byLane.skipped.length > 0)
      .map(lane => ({ view: lane, title: LANES[lane].title, dot: LANES[lane].dot, count: byLane[lane].length })),
    { view: "all", title: "Todos", count: total },
  ];

  return (
    <div className="space-y-4">
      <section aria-label="Avance del ciclo" className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
        {(category || categories.every(item => item.total > 0)) && (
          <div role="group" aria-label="Categoría" className="mb-4 grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-1 sm:inline-grid sm:min-w-[28rem]">
            {categories.map(item => (
              <button key={item.value ?? "all"} type="button" aria-pressed={category === item.value} onClick={() => setState(current => ({ ...current, category: item.value }))}
                aria-label={`${item.value ? CATEGORY_NOUNS[item.value].title : "Todo"}: ${item.done} de ${item.total} contados`}
                className={`flex min-h-10 flex-col items-center justify-center rounded-md px-2 py-1 text-sm transition-colors sm:flex-row sm:gap-2 ${category === item.value
                  ? "bg-white font-semibold text-teal-800 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}>
                {item.value ? CATEGORY_NOUNS[item.value].title : "Todo"}
                <span className="text-xs font-normal tabular-nums text-slate-500">{item.done}/{item.total}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
          <p className="text-slate-600">
            <span className="text-3xl font-bold tabular-nums text-slate-900">{counted}</span> de {total} {noun.many} contados
          </p>
          <p className="text-sm text-slate-500">
            {countedToday > 0 && <><strong className="text-slate-700">{countedToday}</strong> hoy · </>}
            {remaining ? `quedan ${remaining}` : "todo contado"}
            {balanceDate && <> · saldos NOW del {balanceDate}</>}
          </p>
        </div>
        <div role="progressbar" aria-label="Productos contados" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}
          className="mt-3 flex h-3 gap-0.5 overflow-hidden rounded-full bg-slate-100">
          {(["balanced", "difference", "recount", "skipped"] as Lane[]).map(lane => byLane[lane].length > 0 && (
            <div key={lane} className={`${LANES[lane].dot} transition-[width] duration-500`} style={{ width: `${(byLane[lane].length / total) * 100}%` }} title={`${LANES[lane].title}: ${byLane[lane].length}`} />
          ))}
        </div>
        {last && (
          <p className="mt-2 text-sm text-slate-600">
            Último contado: <button type="button" className="text-left font-semibold text-teal-800 hover:underline" onClick={() => onOpen(last)}>{last.productName}</button>, {momentLabel(last.countedAt, last.countedDate).toLowerCase()}
          </p>
        )}
        <div className="mt-4 grid grid-cols-3 gap-2 sm:auto-cols-fr sm:grid-flow-col sm:grid-cols-none">
          {cards.map(card => (
            <button key={card.view} type="button" aria-pressed={view === card.view} onClick={() => setState(current => ({ ...current, view: card.view }))}
              className={`min-h-16 rounded-lg border px-3 py-2 text-left transition-colors ${view === card.view
                ? "border-teal-700 bg-teal-50 ring-1 ring-teal-700" : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50"}`}>
              <span className="flex items-center gap-1.5 text-xs text-slate-600">
                {card.dot && <span className={`h-2 w-2 shrink-0 rounded-full ${card.dot}`} aria-hidden />}{card.title}
              </span>
              <span className="mt-0.5 block text-xl font-bold tabular-nums text-slate-900">{card.count}</span>
            </button>
          ))}
        </div>
      </section>

      {moved.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <p className="min-w-0 flex-1">
            <strong>El saldo de NOW cambió después de contar {moved.length === 1 ? `1 ${noun.one}` : `${moved.length} ${noun.many}`}.</strong> Su diferencia sigue comparada con el saldo anterior.
          </p>
          <button type="button" className="min-h-10 font-semibold underline-offset-2 hover:underline" onClick={() => setState(current => ({ ...current, view: view === "moved" ? null : "moved" }))}>
            {view === "moved" ? "Volver" : "Ver cuáles"}
          </button>
        </div>
      )}

      <CycleProductList source={view === "all" ? products : view === "moved" ? moved : byLane[view]} view={view} category={category}
        table={state.tables[view] ?? EMPTY_VIEW} onTableChange={updateTable} onCount={onCount} onOpen={onOpen} onExportPdf={view === "pending" ? onExportPdf : undefined} />
    </div>
  );
}

/** Lista con buscador y columnas que se ordenan y filtran. */
export function CycleProductList({ source, view, category = null, table, onTableChange: updateTable, onCount, onOpen, onExportPdf, readOnly = false }: {
  /** Oculta los botones de contar a quien no puede registrar. */
  readOnly?: boolean;
  source: CycleProduct[]; view: View; category?: Category | null;
  table: TableView; onTableChange: (change: (current: TableView) => TableView) => void;
  onCount: (product: CycleProduct) => void; onOpen: (product: CycleProduct) => void;
  onExportPdf?: (products: CycleProduct[], selection: string) => void;
}) {
  const [search, setSearch] = useState("");
  const noun = nounOf(category);
  const columns = useMemo(() => columnsOf(view, category), [view, category]);
  const found = useMemo(() => {
    const words = normalize(search).split(/\s+/).filter(Boolean);
    return source.filter(p => { const text = normalize(`${p.code} ${p.productName} ${p.location ?? ""}`); return words.every(word => text.includes(word)); });
  }, [source, search]);
  const visible = useMemo(() => sortRows(filterRows(found, columns, table.filters), columns, table.sort, suggested), [found, columns, table]);
  const filtered = search.trim() !== "" || columns.some(column => isActive(table.filters[column.id]));
  const clearFilters = () => { setSearch(""); updateTable(current => ({ ...current, filters: {} })); };

  return (
      <section aria-label="Productos del ciclo" className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input className="h-10 bg-white pl-9 pr-9" aria-label="Buscar producto" placeholder="Buscar por código, nombre o ubicación..." value={search} onChange={e => setSearch(e.target.value)} />
            {search && <button type="button" aria-label="Borrar búsqueda" onClick={() => setSearch("")} className="absolute right-0 top-0 flex h-10 w-9 items-center justify-center text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
          </div>
          {onExportPdf && (
            <Button type="button" variant="outline" className="h-10 max-sm:w-10 max-sm:p-0" aria-label="Hoja PDF para contar" disabled={visible.length === 0}
              onClick={() => onExportPdf(visible, [category && CATEGORY_NOUNS[category].title, describeFilters(columns, table.filters)].filter(Boolean).join("; ") || "Todos")} title="Hoja para anotar a mano los primeros 10 productos de la lista">
              <FileText className="h-4 w-4 sm:mr-1.5" /> <span className="max-sm:hidden">Hoja PDF</span>
            </Button>
          )}
          {(filtered || table.sort) && (
            <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
              <span role="status">{filtered ? `${visible.length} de ${source.length} ${noun.many}` : `${source.length} ${noun.many}`}</span>
              {filtered && <button type="button" className="min-h-8 font-medium text-teal-800 hover:underline" onClick={clearFilters}>Quitar filtros</button>}
              {table.sort && <button type="button" className="min-h-8 font-medium text-teal-800 hover:underline" onClick={() => updateTable(current => ({ ...current, sort: null }))}>Volver al orden sugerido</button>}
            </div>
          )}
        </div>

        {/* Alto limitado en computadora para que los títulos queden fijos al bajar, como en Excel */}
        <div className="lg:max-h-[calc(100vh-7rem)] lg:overflow-auto">
          <table className="w-full border-separate border-spacing-0 text-left text-sm max-lg:block lg:min-w-[64rem] lg:table-fixed">
            <ColumnHeaders scope={view} columns={columns} rows={found} table={table} onChange={updateTable}>
              <th scope="col" className="hidden border-b border-slate-200 bg-slate-50 lg:sticky lg:top-0 lg:z-10 lg:table-cell lg:w-[6.75rem]"><span className="sr-only">Acción</span></th>
            </ColumnHeaders>
            <tbody className="max-lg:block">
              {visible.map(product => <ProductRow key={product.id} product={product} columns={columns} showLane={view === "all"} readOnly={readOnly} onCount={onCount} onOpen={onOpen} />)}
            </tbody>
          </table>
          {visible.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-4 py-14 text-center text-sm text-slate-500">
              {filtered ? <PackageX className="h-8 w-8 text-slate-300" /> : <CheckCircle2 className="h-8 w-8 text-emerald-500" />}
              <p>{filtered ? "Ningún producto coincide con el filtro." : view === "all" || view === "moved" ? "El ciclo no tiene productos." : LANES[view].empty.replace("productos", noun.many).replace("producto", noun.one)}</p>
            </div>
          )}
        </div>
      </section>
  );
}

function LaneTag({ lane }: { lane: Lane }) {
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><span className={`h-2 w-2 shrink-0 rounded-full ${LANES[lane].dot}`} aria-hidden />{LANES[lane].title}</span>;
}

function Cell({ column, product: p }: { column: string; product: CycleProduct }) {
  const quantity = (value: number | null, strong = false) => value === null ? <span className="text-slate-400">—</span>
    : <span className={`font-mono tabular-nums ${strong ? "font-semibold text-slate-900" : ""}`}>{fmt(value)} <span className="font-sans text-xs text-slate-500">{p.unit}</span></span>;
  switch (column) {
    case "code": return <span className="font-mono text-xs">{p.code}</span>;
    case "category": return <>{p.category}</>;
    case "lane": return <LaneTag lane={laneOf(p)} />;
    case "location": return p.location ? <>{p.location}</> : <span className="text-slate-400">Sin ubicación</span>;
    case "consumption": return <span title={p.currentUltimoConsumo ?? undefined} className={isOld(p) ? "font-medium text-amber-800" : ""}>{consumptionAge(p.currentUltimoConsumo)}</span>;
    case "counted": return <span title={p.countedDate ?? undefined}>{momentLabel(p.countedAt, p.countedDate)}</span>;
    case "now": case "system": return quantity(COLUMNS[column].value(p));
    case "physical": return quantity(p.physicalCount, true);
    case "difference": return (
      <span className={`font-mono font-semibold tabular-nums ${differenceColor(p.difference)}`}>
        {p.difference === null ? "—" : Math.abs(p.difference) < 0.01 ? "0" : signed(p.difference)}
      </span>
    );
    default: return null;
  }
}

const isOld = (p: CycleProduct) => (daysSinceConsumption(p.currentUltimoConsumo) ?? 0) >= 365;

function ProductRow({ product: p, columns, showLane, readOnly, onCount, onOpen }: {
  product: CycleProduct; columns: Column<CycleProduct>[]; showLane: boolean; readOnly: boolean; onCount: (p: CycleProduct) => void; onOpen: (p: CycleProduct) => void;
}) {
  const lane = laneOf(p);
  const moved = balanceMoved(p);
  const age = consumptionAge(p.currentUltimoConsumo);
  const cell = "border-b border-slate-100 lg:px-3 lg:py-2.5";
  return (
    // El clic en cualquier parte de la fila abre el detalle; el del nombre llega aquí también con el teclado.
    <tr onClick={() => onOpen(p)} className="cursor-pointer hover:bg-slate-50 max-lg:flex max-lg:items-center max-lg:gap-3 max-lg:border-b max-lg:border-slate-100 max-lg:px-4 max-lg:py-2.5">
      {columns.map(column => column.id !== "name" ? (
        <td key={column.id} className={`hidden text-slate-600 lg:table-cell ${column.id === "location" ? "break-words" : "whitespace-nowrap"} ${cell} ${column.align === "right" ? "text-right" : ""}`}>
          <Cell column={column.id} product={p} />
        </td>
      ) : (
        <td key={column.id} className={`min-w-0 max-lg:flex-1 max-lg:border-b-0 ${cell}`}>
          <button type="button" aria-label={`Ver detalle de ${p.productName}`} className="block rounded text-left font-semibold leading-snug text-slate-900">{p.productName}</button>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
            <span className="font-mono lg:hidden">{p.code}</span>
            {columns.some(column => column.id === "category") && <span className="lg:hidden">{p.category}</span>}
            {showLane && <span className="lg:hidden"><LaneTag lane={lane} /></span>}
            {!isUncounted(lane) && p.countedDate && <span className="lg:hidden">{momentLabel(p.countedAt, p.countedDate)}</span>}
            {p.countParts > 1 && <span>{p.countParts} partes sumadas</span>}
            {p.status === "verified" && <span className="inline-flex items-center gap-1 font-medium text-emerald-700"><CheckCircle2 className="h-3 w-3" />Verificado</span>}
          </span>
          {lane === "recount" && (
            <span className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-800">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />Hubo consumo después del conteo. NOW ahora: {fmt(p.currentQuantity)} {p.unit}
            </span>
          )}
          {moved && (
            <span className={`mt-1 flex items-start gap-1 text-xs font-medium ${moved === "matches" ? "text-emerald-700" : "text-amber-800"}`}>
              {moved === "matches" ? <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" /> : <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />}
              {moved === "matches" ? "NOW ya tiene la cantidad que contaste" : `NOW cambió después del conteo: ahora ${fmt(p.currentQuantity)} ${p.unit}`}
            </span>
          )}
          {/* Celular: los datos van en una línea bajo el nombre */}
          <span className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-600 lg:hidden">
            {isUncounted(lane) ? <>
              <span>NOW <strong className="font-mono">{fmt(p.currentQuantity)}</strong> {p.unit}</span>
              {p.location && <span>{p.location}</span>}
              <span className={isOld(p) ? "font-medium text-amber-800" : ""}>{age === "Sin fecha" ? "Sin consumo registrado" : `Consumo: ${age.toLowerCase()}`}</span>
            </> : <>
              <span>Sistema <span className="font-mono">{fmt(systemAtCount(p))}</span></span>
              <span>Físico <strong className="font-mono">{fmt(p.physicalCount)}</strong> {p.unit}</span>
              {p.difference !== null && Math.abs(p.difference) >= 0.01 && <strong className={`font-mono ${differenceColor(p.difference)}`}>{signed(p.difference)}</strong>}
              {p.location && <span>{p.location}</span>}
            </>}
          </span>
        </td>
      ))}
      <td className={`shrink-0 text-right max-lg:border-b-0 ${cell}`} onClick={event => event.stopPropagation()}>
        {readOnly || (lane === "balanced" && moved !== "changed")
          ? <Button type="button" variant="ghost" size="sm" className="h-10 text-slate-500 lg:h-9" onClick={() => onOpen(p)}>Ver <ChevronRight className="ml-0.5 h-4 w-4" /></Button>
          : <Button type="button" size="sm" variant="outline" aria-label={`${lane === "pending" ? "Contar" : "Recontar"} ${p.productName}`}
            className={`h-10 lg:h-9 ${lane === "pending" ? "border-emerald-600 text-emerald-700 hover:bg-emerald-50 hover:text-emerald-800" : ""}`} onClick={() => onCount(p)}>
            {lane === "pending" ? "Contar" : "Recontar"}
          </Button>}
      </td>
    </tr>
  );
}

// ── Detalle ───────────────────────────────────────────────────────────────────

export function ProductDetailDialog({ product: p, canVerify, canUpdateBalance, verifying, readOnly = false, onVerify, onCount, onClose }: {
  product: CycleProduct | null; canVerify: boolean; canUpdateBalance: boolean; verifying: boolean; readOnly?: boolean;
  onVerify: (p: CycleProduct) => void; onCount: (p: CycleProduct) => void; onClose: () => void;
}) {
  if (!p) return null;
  const lane = laneOf(p);
  const hasCount = p.physicalCount !== null;
  const changed = p.inventoryRecordId !== null && p.currentQuantity !== null && systemAtCount(p) !== null && (lane === "recount" || balanceMoved(p) !== null);
  const facts: Array<[string, string]> = [
    ...(hasCount ? [["Contado", `${momentLabel(p.countedAt, p.countedDate)}${p.countParts > 1 ? `, suma de ${p.countParts} partes` : ""}`] as [string, string]] : []),
    ["Categoría", p.category],
    ["Ubicación", p.location || "Sin ubicación registrada"],
    ["Último consumo", p.currentUltimoConsumo && p.currentUltimoConsumo > "2013-01-01" ? `${p.currentUltimoConsumo} (${consumptionAge(p.currentUltimoConsumo).toLowerCase()})` : "Sin fecha confiable"],
    ["Saldo NOW", p.currentQuantity === null ? "Sin saldo cargado" : `${fmt(p.currentQuantity)} ${p.unit}${p.currentBalanceDate ? `, al ${p.currentBalanceDate}` : ""}`],
    ...(p.notes ? [["Observaciones", p.notes] as [string, string]] : []),
  ];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader className="text-left">
          <DialogTitle className="pr-6 leading-snug">{p.productName}</DialogTitle>
          <DialogDescription className="flex items-center gap-2">
            <span className="font-mono">{p.code}</span>
            <span className="inline-flex items-center gap-1.5"><span className={`h-2 w-2 rounded-full ${LANES[lane].dot}`} aria-hidden />{LANES[lane].title}{p.status === "verified" ? ", verificado" : ""}</span>
          </DialogDescription>
        </DialogHeader>
        {hasCount && (
          <dl className="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50 text-center">
            {([["Sistema al contar", fmt(systemAtCount(p)), "text-slate-700"], ["Físico", fmt(p.physicalCount), "text-slate-900"],
              ["Diferencia", p.difference === null ? "—" : signed(p.difference), differenceColor(p.difference)]] as const).map(([label, value, color]) => (
              <div key={label} className="min-w-0 px-2 py-3">
                <dt className="text-xs text-slate-500">{label}</dt>
                <dd className={`mt-0.5 font-mono text-base font-bold tabular-nums sm:text-lg ${color}`}>{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {changed && (
          <BalanceChangePanel recordId={p.inventoryRecordId!} unit={p.unit} counted={p.physicalCount!} before={systemAtCount(p)!} canUpdate={canUpdateBalance} onUpdated={onClose}
            change={{ quantity: p.currentQuantity!, balanceDate: p.currentBalanceDate, ultimoConsumo: p.currentUltimoConsumo, consumptionAlert: lane === "recount" }} />
        )}
        {lane === "recount" && !changed && (
          <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> NOW registró consumo después de este conteo. Vuelve a pesarlo para que el resultado sea válido.
          </p>
        )}
        <dl className="divide-y divide-slate-100 text-sm">
          {facts.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 py-2">
              <dt className="shrink-0 text-slate-500">{label}</dt><dd className="min-w-0 text-right font-medium text-slate-800">{value}</dd>
            </div>
          ))}
        </dl>
        <DialogFooter className="gap-2 sm:space-x-0">
          {canVerify && p.status === "counted" && hasCount && (
            <Button variant="outline" className="h-11" disabled={verifying} onClick={() => onVerify(p)}><CheckCircle2 className="mr-2 h-4 w-4" /> Marcar verificado</Button>
          )}
          {!readOnly && <Button className="h-11 bg-emerald-600 hover:bg-emerald-700" onClick={() => onCount(p)}>
            <Target className="mr-2 h-4 w-4" /> {!hasCount ? "Contar" : lane === "recount" ? "Recontar" : "Volver a contar"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
