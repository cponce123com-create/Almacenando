/**
 * inventory-log.tsx — registro de conteos: lo último que se pesó sale arriba.
 * Cada título ordena y filtra. Los pendientes salen del ciclo abierto.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, Box, ClipboardList, Loader2, Plus, Search, Trash2, X } from "lucide-react";
import { ColumnHeaders } from "@/components/ColumnHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AGES, ageRange, consumptionAge, daysSinceConsumption } from "@/lib/consumption";
import { momentLabel } from "@/lib/date";
import { EMPTY_VIEW, filterRows, isActive, normalize, sortRows, type Column, type TableView } from "@/lib/table-view";
import { CycleProductList, ProductDetailDialog, laneOf, type Category, type CycleProduct } from "./inventory-cycle-board";
import { apiJson, productCategory, type InventoryRecord, type Product } from "./inventory-partials";

interface Row extends InventoryRecord {
  code: string; name: string; unit: string; category: Category | null;
  difference: number | null; boxCount: number; lastConsumption: string | null;
}

const fmt = (value: number) => value.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const AZ: [string, string] = ["Ordenar de A a Z", "Ordenar de Z a A"];
const LOW_HIGH: [string, string] = ["Ordenar de menor a mayor", "Ordenar de mayor a menor"];
const OLD_NEW: [string, string] = ["Más antiguo primero", "Más reciente primero"];

function resultOf(r: Row): string {
  if (r.supersededAt) return "Reemplazado por un reconteo";
  if (r.difference === null) return "Sin comparar";
  return Math.abs(r.difference) < 0.01 ? "Exacto" : r.difference < 0 ? "Falta" : "Sobra";
}

const COLUMNS: Column<Row>[] = [
  { id: "when", title: "Contado", value: r => r.createdAt || r.recordDate, facet: r => r.recordDate, facetDescending: true, sortLabels: OLD_NEW, className: "lg:w-[7.75rem]" },
  { id: "code", title: "Código", value: r => r.code, facet: r => r.code, sortLabels: AZ, className: "lg:w-[6.25rem]" },
  { id: "name", title: "Producto", value: r => r.name, facet: r => r.name, sortLabels: AZ },
  { id: "category", title: "Categoría", value: r => r.category, facet: r => r.category ?? "Sin producto", sortLabels: AZ, className: "lg:w-[7rem]" },
  { id: "location", title: "Ubicación", value: r => r.location || null, facet: r => r.location || "Sin ubicación", sortLabels: AZ, className: "lg:w-[7.5rem]" },
  { id: "system", title: "Sistema", value: r => Number(r.previousBalance), range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-[7.25rem]" },
  { id: "physical", title: "Físico", value: r => r.physicalCount ?? null, range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-[7.25rem]" },
  { id: "difference", title: "Diferencia", value: r => r.difference, facet: resultOf, facetOrder: ["Falta", "Sobra", "Exacto", "Reemplazado por un reconteo", "Sin comparar"], sortLabels: ["Faltantes primero", "Sobrantes primero"], align: "right", className: "lg:w-[7.25rem]" },
  { id: "boxes", title: "Cajas", value: r => r.boxCount, range: true, sortLabels: LOW_HIGH, align: "right", className: "lg:w-24" },
  { id: "consumption", title: "Último consumo", value: r => daysSinceConsumption(r.lastConsumption) === null ? null : r.lastConsumption, facet: r => ageRange(r.lastConsumption), facetOrder: AGES, sortLabels: OLD_NEW, className: "lg:w-40" },
];

/** Sin elegir columna, el último registro guardado va primero. */
const latestFirst = (a: Row, b: Row) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || b.recordDate.localeCompare(a.recordDate) || b.id.localeCompare(a.id);

type Tab = "counted" | "pending";
interface LogView { tab: Tab; counted: TableView; pending: TableView }
const VIEW_KEY = "inventory_log_view";
const DEFAULT_VIEW: LogView = { tab: "counted", counted: EMPTY_VIEW, pending: EMPTY_VIEW };
function loadView(): LogView {
  try { return { ...DEFAULT_VIEW, ...JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "{}") }; } catch { return DEFAULT_VIEW; }
}

export function InventoryLog({ warehouse, records, productMap, lastConsumptionOf, loading, failed, canWrite, canDelete, currentOnly, onNew, onCount, onEdit, onViewBoxes, onDelete }: {
  warehouse: string; records: InventoryRecord[]; productMap: Record<string, Product>;
  lastConsumptionOf: (product: Product) => string | null;
  loading: boolean; failed: boolean; canWrite: boolean; canDelete: boolean;
  /** Casilla que deja solo la ronda abierta o el día de hoy. */
  currentOnly: { label: string; matches: (record: InventoryRecord) => boolean };
  onNew: () => void; onCount: (productId: string) => void; onEdit: (record: InventoryRecord) => void;
  onViewBoxes: (record: InventoryRecord) => void; onDelete: (record: InventoryRecord) => void;
}) {
  const [view, setView] = useState(loadView);
  const [search, setSearch] = useState("");
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [detail, setDetail] = useState<CycleProduct | null>(null);
  useEffect(() => {
    try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* sin espacio */ }
  }, [view]);

  // Mismas consultas que el tablero: los dos muestran los mismos pendientes.
  const { data: cycle } = useQuery<{ id: string } | null>({
    queryKey: ["active-cycle", warehouse],
    queryFn: () => apiJson(`/api/inventory-cycles/active?warehouse=${warehouse}`),
  });
  const { data: progress } = useQuery<{ products: CycleProduct[] }>({
    queryKey: ["cycle-progress", cycle?.id],
    queryFn: () => apiJson(`/api/inventory-cycles/${cycle!.id}/progress`),
    enabled: Boolean(cycle?.id),
  });
  const pending = useMemo(() => progress?.products?.filter(p => ["pending", "recount"].includes(laneOf(p))) ?? null, [progress]);
  const tab: Tab = pending ? view.tab : "counted";

  const rows = useMemo<Row[]>(() => records.map(record => {
    const product = productMap[record.productId];
    return {
      ...record, code: product?.code ?? "", name: product?.name ?? record.productId, unit: product?.unit ?? "",
      category: product ? productCategory(product) : null, difference: record.countGroup?.difference ?? null,
      boxCount: (record.boxes ?? []).filter(box => box.weight || box.lot || box.photoUrl).length,
      lastConsumption: product ? lastConsumptionOf(product) : null,
    };
  }), [records, productMap, lastConsumptionOf]);
  const changedProducts = useMemo(() => new Set(rows.filter(row => row.balanceChange).map(row => row.productId)).size, [rows]);
  const showChanged = onlyChanged && changedProducts > 0;
  const found = useMemo(() => {
    const words = normalize(search).split(/\s+/).filter(Boolean);
    return rows.filter(row => {
      if (onlyCurrent && !currentOnly.matches(row)) return false;
      if (showChanged && !row.balanceChange) return false;
      const text = normalize(`${row.code} ${row.name} ${row.location ?? ""} ${row.notes ?? ""}`);
      return words.every(word => text.includes(word));
    });
  }, [rows, search, onlyCurrent, currentOnly, showChanged]);
  const table = view.counted;
  const visible = useMemo(() => sortRows(filterRows(found, COLUMNS, table.filters), COLUMNS, table.sort, latestFirst), [found, table]);
  const filtered = search.trim() !== "" || onlyCurrent || showChanged || COLUMNS.some(column => isActive(table.filters[column.id]));
  const change = (key: Tab) => (update: (current: TableView) => TableView) => setView(current => ({ ...current, [key]: update(current[key]) }));
  const clearFilters = () => { setSearch(""); setOnlyCurrent(false); setOnlyChanged(false); change("counted")(current => ({ ...current, filters: {} })); };

  return (
    <div className="space-y-3">
      {pending && (
        <div role="group" aria-label="Qué mostrar" className="grid grid-cols-2 gap-1 rounded-lg bg-slate-200/70 p-1 sm:inline-grid sm:min-w-[22rem]">
          {([["counted", "Contados", rows.length === 1 ? "1 registro" : `${rows.length} registros`], ["pending", "Pendientes", `${pending.length} por contar`]] as const).map(([value, title, note]) => (
            <button key={value} type="button" aria-pressed={tab === value} onClick={() => setView(current => ({ ...current, tab: value }))}
              className={`flex min-h-11 flex-col items-center justify-center rounded-md px-3 py-1 text-sm ${tab === value ? "bg-white font-semibold text-teal-800 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}>
              {title}<span className="text-xs font-normal tabular-nums text-slate-500">{note}</span>
            </button>
          ))}
        </div>
      )}

      {tab === "pending" && pending ? (
        <>
          <CycleProductList source={pending} view="pending" table={view.pending} onTableChange={change("pending")}
            onCount={p => onCount(p.productId)} onOpen={setDetail} readOnly={!canWrite} />
          <ProductDetailDialog product={detail} canVerify={false} canUpdateBalance={canDelete} verifying={false} onVerify={() => undefined} readOnly={!canWrite}
            onCount={p => { setDetail(null); onCount(p.productId); }} onClose={() => setDetail(null)} />
        </>
      ) : (
        <>
        {changedProducts > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-950">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
            <p className="min-w-0 flex-1"><strong>{changedProducts === 1 ? "1 producto contado cambió" : `${changedProducts} productos contados cambiaron`} de saldo en NOW.</strong> Ábrelos para revisar y actualizar el saldo.</p>
            <button type="button" className="min-h-10 font-semibold underline-offset-2 hover:underline" onClick={() => setOnlyChanged(!showChanged)}>{showChanged ? "Ver todos" : "Ver cuáles"}</button>
          </div>
        )}
        <section aria-label="Registro de conteos" className="rounded-xl border border-slate-200 bg-white">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 p-3">
            <div className="relative min-w-0 flex-1 max-sm:basis-full">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input className="h-10 bg-white pl-9 pr-9" aria-label="Buscar en el registro" placeholder="Buscar por código, nombre, ubicación u observación..." value={search} onChange={e => setSearch(e.target.value)} />
              {search && <button type="button" aria-label="Borrar búsqueda" onClick={() => setSearch("")} className="absolute right-0 top-0 flex h-10 w-9 items-center justify-center text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
            </div>
            <label className="flex min-h-10 cursor-pointer select-none items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={onlyCurrent} onChange={e => setOnlyCurrent(e.target.checked)} className="h-4 w-4 rounded border-slate-300 accent-teal-700" />
              {currentOnly.label}
            </label>
            <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600">
              <span role="status">{filtered ? `${visible.length} de ${rows.length} registros` : `${rows.length} registros`}{!table.sort && ", el último arriba"}</span>
              {filtered && <button type="button" className="min-h-8 font-medium text-teal-800 hover:underline" onClick={clearFilters}>Quitar filtros</button>}
              {table.sort && <button type="button" className="min-h-8 font-medium text-teal-800 hover:underline" onClick={() => change("counted")(current => ({ ...current, sort: null }))}>Volver a lo último arriba</button>}
            </div>
          </div>
          {loading ? (
            <p className="flex items-center justify-center gap-3 py-16 text-sm text-slate-500"><Loader2 className="h-5 w-5 animate-spin" /> Cargando registros...</p>
          ) : failed ? (
            <p className="flex flex-col items-center gap-3 py-16 text-sm text-slate-500"><AlertCircle className="h-8 w-8 text-red-400" /> No se pudo cargar el inventario</p>
          ) : (
            <div className="lg:max-h-[calc(100vh-7rem)] lg:overflow-auto">
              <table className="w-full border-separate border-spacing-0 text-left text-sm max-lg:block lg:min-w-[84rem] lg:table-fixed">
                <ColumnHeaders scope="log" columns={COLUMNS} rows={found} table={table} onChange={change("counted")}>
                  {canDelete && <th scope="col" className="hidden border-b border-slate-200 bg-slate-50 lg:sticky lg:top-0 lg:z-10 lg:table-cell lg:w-14"><span className="sr-only">Eliminar</span></th>}
                </ColumnHeaders>
                <tbody className="max-lg:block">
                  {visible.map(row => <LogRow key={row.id} row={row} editable={canWrite && !row.supersededAt} canDelete={canDelete} onEdit={onEdit} onViewBoxes={onViewBoxes} onDelete={onDelete} />)}
                </tbody>
              </table>
              {visible.length === 0 && (
                <div className="flex flex-col items-center gap-3 px-4 py-14 text-center text-sm text-slate-500">
                  <ClipboardList className="h-9 w-9 text-slate-300" />
                  <p>{filtered ? "Ningún registro coincide con el filtro." : `Todavía no hay conteos en ${warehouse}.`}</p>
                  {!filtered && canWrite && <Button variant="outline" size="sm" onClick={onNew}><Plus className="mr-1.5 h-4 w-4" /> Crear primer registro</Button>}
                </div>
              )}
            </div>
          )}
        </section>
        </>
      )}
    </div>
  );
}

function LogRow({ row: r, editable, canDelete, onEdit, onViewBoxes, onDelete }: {
  row: Row; editable: boolean; canDelete: boolean;
  onEdit: (r: InventoryRecord) => void; onViewBoxes: (r: InventoryRecord) => void; onDelete: (r: InventoryRecord) => void;
}) {
  const when = momentLabel(r.createdAt, r.recordDate);
  const parts = r.countGroup?.parts ?? 0;
  const amount = (value: number | null | undefined) => value == null ? "—" : fmt(Number(value));
  const difference = r.difference === null ? "—" : Math.abs(r.difference) < 0.01 ? "Exacto" : `${r.difference > 0 ? "+" : ""}${fmt(r.difference)}`;
  const color = r.difference === null ? "text-slate-400" : Math.abs(r.difference) < 0.01 ? "text-emerald-700" : r.difference > 0 ? "text-blue-700" : "text-rose-700";
  const td = "hidden border-b border-slate-100 px-3 py-2.5 text-slate-600 lg:table-cell";
  const number = `${td} whitespace-nowrap text-right font-mono tabular-nums`;
  const boxes = r.boxCount > 0
    ? <button type="button" aria-label={`Ver ${r.boxCount} cajas de ${r.name}`} onClick={event => { event.stopPropagation(); onViewBoxes(r); }}
      className="inline-flex min-h-8 items-center gap-1 rounded-full bg-slate-100 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-200"><Box className="h-3 w-3" />{r.boxCount}</button>
    : <span className="text-slate-400">—</span>;
  const remove = canDelete && (
    <Button variant="ghost" size="icon" className="h-9 w-9 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label="Eliminar registro"
      onClick={event => { event.stopPropagation(); onDelete(r); }}><Trash2 className="h-4 w-4" /></Button>
  );
  return (
    // El clic en la fila edita; el del nombre llega aquí también con el teclado.
    <tr onClick={() => editable && onEdit(r)}
      className={`${r.supersededAt ? "opacity-60" : ""} ${editable ? "cursor-pointer" : ""} hover:bg-slate-50 max-lg:flex max-lg:items-center max-lg:gap-2 max-lg:border-b max-lg:border-slate-100 max-lg:py-2.5 max-lg:pl-4 max-lg:pr-2`}>
      <td className={`${td} whitespace-nowrap`} title={r.recordDate}>{when}</td>
      <td className={`${td} font-mono text-xs`}>{r.code}</td>
      <td className="min-w-0 max-lg:flex-1 lg:border-b lg:border-slate-100 lg:px-3 lg:py-2.5">
        {editable
          ? <button type="button" aria-label={`Editar conteo de ${r.name} del ${r.recordDate}`} className="block rounded text-left font-semibold leading-snug text-slate-900">{r.name}</button>
          : <span className="block font-semibold leading-snug text-slate-900">{r.name}</span>}
        <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-slate-500">
          <span className="font-medium text-slate-700 lg:hidden">{when}</span>
          <span className="font-mono lg:hidden">{r.code}</span>
          {parts > 1 && <span>1 de {parts} partes, total {fmt(r.countGroup!.total)}</span>}
          {r.supersededAt && <span className="font-medium">Reemplazado por un reconteo</span>}
          {r.missingLabel && <span className="font-medium text-amber-800">Falta etiqueta</span>}
        </span>
        {r.balanceChange && r.countGroup && (
          <span className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-800">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            {Math.abs(r.balanceChange.quantity - r.countGroup.systemBalance) < 0.0005 ? "NOW registró consumo" : `Saldo cambió: ${fmt(r.countGroup.systemBalance)} → ${fmt(r.balanceChange.quantity)}`}
          </span>
        )}
        {r.notes && <span className="mt-0.5 block text-xs text-slate-500">{r.notes}</span>}
        <span className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-slate-600 lg:hidden">
          <span>Sistema <span className="font-mono">{amount(r.previousBalance)}</span></span>
          <span>Físico <strong className="font-mono">{amount(r.physicalCount)}</strong> {r.unit}</span>
          <strong className={color}>{difference}</strong>
          {r.location && <span>{r.location}</span>}
        </span>
      </td>
      <td className={td}>{r.category ?? "—"}</td>
      <td className={`${td} break-words`}>{r.location || <span className="text-slate-400">Sin ubicación</span>}</td>
      <td className={number}>{amount(r.previousBalance)}</td>
      <td className={number}><span className="font-semibold text-slate-900">{amount(r.physicalCount)}</span> <span className="font-sans text-xs text-slate-500">{r.unit}</span></td>
      <td className={number}><span className={`font-semibold ${color}`}>{difference}</span></td>
      <td className={`${td} text-right`}>{boxes}</td>
      <td className={`${td} whitespace-nowrap`} title={r.lastConsumption ?? undefined}>{consumptionAge(r.lastConsumption)}</td>
      {canDelete && <td className="shrink-0 text-right lg:border-b lg:border-slate-100 lg:px-2">{remove}</td>}
    </tr>
  );
}
