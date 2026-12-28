/**
 * inventory-cycle-board.tsx — avance y lista de productos del conteo cíclico.
 * Las tarjetas de estado son a la vez el resumen y el filtro de la lista.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, FileText, PackageX, Search, Target, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { todayPeru } from "@/lib/date";

export interface CycleProduct {
  id: string; cycleId: string; productId: string;
  initialQuantity: number | null; finalQuantity: number | null;
  initialUltimoConsumo: string | null; finalUltimoConsumo: string | null;
  status: string; countedDate: string | null; physicalCount: number | null;
  countedBy: string | null; difference: number | null; notes: string | null;
  inventoryRecordId: string | null; priority: number;
  /** Pesajes que suman el conteo físico. */
  countParts: number;
  code: string; productName: string; unit: string;
  warehouse: string; location?: string | null; category?: string | null;
  currentQuantity: number | null; currentBalanceDate: string | null; currentUltimoConsumo: string | null;
}

// ── Estados ───────────────────────────────────────────────────────────────────

export type Lane = "pending" | "difference" | "recount" | "balanced" | "skipped";
type View = Lane | "all";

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

// ── Antigüedad del último consumo ─────────────────────────────────────────────

function daysSinceConsumption(date: string | null | undefined): number | null {
  // NOW usa 2013-01-01 como fecha provisional cuando no hay consumo confiable.
  if (!date || date <= "2013-01-01") return null;
  const days = Math.floor((Date.parse(`${todayPeru()}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
  return Number.isFinite(days) ? Math.max(0, days) : null;
}

const INACTIVITY = [
  { value: "all", label: "Antigüedad", min: 0, max: Infinity },
  { value: "3-6", label: "3 a 6 meses", min: 90, max: 180 },
  { value: "6-9", label: "6 a 9 meses", min: 180, max: 270 },
  { value: "9-12", label: "9 a 12 meses", min: 270, max: 365 },
  { value: "12+", label: "Más de 12 meses", min: 365, max: Infinity },
  { value: "unknown", label: "Sin fecha", min: 0, max: 0 },
];
function matchesInactivity(product: CycleProduct, value: string): boolean {
  if (value === "all") return true;
  const days = daysSinceConsumption(product.currentUltimoConsumo);
  if (value === "unknown") return days === null;
  const range = INACTIVITY.find(option => option.value === value);
  return days !== null && !!range && days >= range.min && days < range.max;
}

function consumptionAge(date: string | null | undefined): string {
  const days = daysSinceConsumption(date);
  if (days === null) return "Sin fecha";
  if (days === 0) return "Hoy";
  if (days < 60) return `Hace ${days} ${days === 1 ? "día" : "días"}`;
  return `Hace ${Math.floor(days / 30.44)} meses`;
}

const fmt = (value: number | null) => value === null ? "—" : value.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const signed = (value: number) => `${value > 0 ? "+" : ""}${fmt(value)}`;
/** Saldo contra el que se comparó el conteo (el de NOW puede haber cambiado después). */
const systemAtCount = (p: CycleProduct) => p.physicalCount !== null && p.difference !== null ? Number((p.physicalCount - p.difference).toFixed(3)) : null;
const differenceColor = (value: number | null) => value === null ? "text-slate-500" : Math.abs(value) < 0.01 ? "text-emerald-700" : value > 0 ? "text-blue-700" : "text-rose-700";

// ── Preferencias de la vista: se conservan al ir a contar y volver ────────────

type Sort = "suggested" | "location" | "code";
interface ViewState { view: View | null; sort: Sort; inactivity: string }
const VIEW_KEY = "cycle_board_view";
function loadView(): ViewState {
  const fallback: ViewState = { view: null, sort: "suggested", inactivity: "all" };
  try { return { ...fallback, ...JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? "{}") }; } catch { return fallback; }
}

const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
const normalize = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function compareBy(sort: Sort) {
  return (a: CycleProduct, b: CycleProduct) => {
    if (sort === "location") {
      if (!a.location !== !b.location) return a.location ? -1 : 1;
      const order = collator.compare(a.location ?? "", b.location ?? "");
      if (order) return order;
    }
    if (sort === "suggested") {
      const lane = laneOf(a);
      // Pendientes: los que llevan más tiempo quietos. Contados: la diferencia más grande.
      const order = lane === "pending" ? b.priority - a.priority : Math.abs(b.difference ?? 0) - Math.abs(a.difference ?? 0);
      if (order) return order;
    }
    return collator.compare(a.code, b.code);
  };
}

interface Section { key: string; title?: string; dot?: string; lane: Lane; rows: CycleProduct[] }

// ── Tablero ───────────────────────────────────────────────────────────────────

export function CycleBoard({ products, onCount, onOpen, onExportPdf }: {
  products: CycleProduct[];
  onCount: (product: CycleProduct) => void;
  onOpen: (product: CycleProduct) => void;
  /** Recibe los productos pendientes tal como se ven en la lista. */
  onExportPdf: (products: CycleProduct[], selection: string) => void;
}) {
  const [state, setState] = useState(loadView);
  const [search, setSearch] = useState("");
  const update = (change: Partial<ViewState>) => setState(current => ({ ...current, ...change }));
  useEffect(() => { try { sessionStorage.setItem(VIEW_KEY, JSON.stringify(state)); } catch { /* sin espacio */ } }, [state]);

  const byLane = useMemo(() => {
    const result: Record<Lane, CycleProduct[]> = { pending: [], recount: [], difference: [], balanced: [], skipped: [] };
    for (const product of products) result[laneOf(product)].push(product);
    return result;
  }, [products]);

  // Sin elección, se muestra lo primero que tenga trabajo por hacer.
  const view: View = state.view ?? LANE_ORDER.find(lane => byLane[lane].length > 0) ?? "pending";
  const total = products.length;
  const counted = byLane.balanced.length + byLane.difference.length;
  const percent = total > 0 ? Math.round((counted / total) * 100) : 0;
  const countedToday = products.filter(p => p.countedDate === todayPeru() && p.physicalCount !== null).length;
  const remaining = [
    byLane.pending.length > 0 && `${byLane.pending.length} por contar`,
    byLane.recount.length > 0 && `${byLane.recount.length} por recontar`,
  ].filter(Boolean).join(" y ");

  const sections = useMemo<Section[]>(() => {
    const words = normalize(search).split(/\s+/).filter(Boolean);
    const pick = (rows: CycleProduct[]) => rows
      .filter(p => { const text = normalize(`${p.code} ${p.productName} ${p.location ?? ""}`); return words.every(word => text.includes(word)); })
      .sort(compareBy(state.sort));
    if (view === "all") {
      return LANE_ORDER.map(lane => ({ key: lane, title: LANES[lane].title, dot: LANES[lane].dot, lane, rows: pick(byLane[lane]) }))
        .filter(section => section.rows.length > 0);
    }
    const rows = pick(byLane[view]).filter(p => view !== "pending" || matchesInactivity(p, state.inactivity));
    if (state.sort !== "location") return rows.length ? [{ key: view, lane: view, rows }] : [];
    const groups = new Map<string, CycleProduct[]>();
    for (const row of rows) { const key = row.location || "Sin ubicación registrada"; groups.set(key, [...(groups.get(key) ?? []), row]); }
    return [...groups].map(([title, groupRows]) => ({ key: title, title, lane: view, rows: groupRows }));
  }, [byLane, view, search, state.sort, state.inactivity]);
  const visible = sections.flatMap(section => section.rows);
  const inactivityLabel = INACTIVITY.find(option => option.value === state.inactivity)?.label ?? "";
  const filtered = search.trim() !== "" || (view === "pending" && state.inactivity !== "all");

  const cards: Array<{ view: View; title: string; dot?: string; count: number }> = [
    ...LANE_ORDER.filter(lane => lane !== "skipped" || byLane.skipped.length > 0)
      .map(lane => ({ view: lane, title: LANES[lane].title, dot: LANES[lane].dot, count: byLane[lane].length })),
    { view: "all", title: "Todos", count: total },
  ];

  return (
    <div className="space-y-4">
      <section aria-label="Avance del ciclo" className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-1">
          <p className="text-slate-600">
            <span className="text-3xl font-bold tabular-nums text-slate-900">{counted}</span> de {total} productos contados
          </p>
          <p className="text-sm text-slate-500">
            {countedToday > 0 && <><strong className="text-slate-700">{countedToday}</strong> hoy · </>}
            {remaining ? `quedan ${remaining}` : "todo contado"}
          </p>
        </div>
        <div role="progressbar" aria-label="Productos contados" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}
          className="mt-3 flex h-3 gap-0.5 overflow-hidden rounded-full bg-slate-100">
          {(["balanced", "difference", "recount", "skipped"] as Lane[]).map(lane => byLane[lane].length > 0 && (
            <div key={lane} className={`${LANES[lane].dot} transition-[width] duration-500`} style={{ width: `${(byLane[lane].length / total) * 100}%` }} title={`${LANES[lane].title}: ${byLane[lane].length}`} />
          ))}
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 sm:auto-cols-fr sm:grid-flow-col sm:grid-cols-none">
          {cards.map(card => (
            <button key={card.view} type="button" aria-pressed={view === card.view} onClick={() => update({ view: card.view })}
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

      <section aria-label="Productos del ciclo" className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
          <div className="relative min-w-full flex-1 sm:min-w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input className="h-10 bg-white pl-9 pr-9" aria-label="Buscar producto" placeholder="Buscar por código, nombre o ubicación..." value={search} onChange={e => setSearch(e.target.value)} />
            {search && <button type="button" aria-label="Borrar búsqueda" onClick={() => setSearch("")} className="absolute right-0 top-0 flex h-10 w-9 items-center justify-center text-slate-400 hover:text-slate-700"><X className="h-4 w-4" /></button>}
          </div>
          {view === "pending" && (
            <select aria-label="Tiempo sin consumo" value={state.inactivity} onChange={e => update({ inactivity: e.target.value })}
              className="h-10 min-w-0 flex-1 rounded-md border border-input bg-white px-2 text-sm sm:flex-none">
              {INACTIVITY.map(option => (
                <option key={option.value} value={option.value}>{option.label}{option.value !== "all" && ` (${byLane.pending.filter(p => matchesInactivity(p, option.value)).length})`}</option>
              ))}
            </select>
          )}
          <span className="hidden pl-1 text-sm text-slate-500 sm:inline" aria-hidden>Ordenar por</span>
          <select aria-label="Ordenar por" value={state.sort} onChange={e => update({ sort: e.target.value as Sort })}
            className="h-10 min-w-0 flex-1 rounded-md border border-input bg-white px-2 text-sm sm:flex-none">
            <option value="suggested">Sugerido</option>
            <option value="location">Ubicación</option>
            <option value="code">Código</option>
          </select>
          {view === "pending" && (
            <Button type="button" variant="outline" className="h-10 max-sm:w-10 max-sm:p-0" aria-label="Hoja PDF para contar" disabled={visible.length === 0}
              onClick={() => onExportPdf(visible, state.inactivity === "all" ? "Todos" : inactivityLabel)} title="Hoja para anotar a mano los primeros 10 productos de la lista">
              <FileText className="h-4 w-4 sm:mr-1.5" /> <span className="max-sm:hidden">Hoja PDF</span>
            </Button>
          )}
        </div>

        {visible.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-4 py-14 text-center text-sm text-slate-500">
            {filtered ? <PackageX className="h-8 w-8 text-slate-300" /> : <CheckCircle2 className="h-8 w-8 text-emerald-500" />}
            <p>{filtered ? "Ningún producto coincide con el filtro." : view === "all" ? "El ciclo no tiene productos." : LANES[view].empty}</p>
            {filtered && <Button variant="outline" size="sm" onClick={() => { setSearch(""); update({ inactivity: "all" }); }}>Quitar filtros</Button>}
          </div>
        ) : sections.map((section, index) => (
          <Fragment key={section.key}>
            {section.title && (
              <h3 className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 font-sans text-sm font-semibold text-slate-700">
                {section.dot && <span className={`h-2 w-2 rounded-full ${section.dot}`} aria-hidden />}
                {section.title} <span className="font-normal text-slate-500">{section.rows.length}</span>
              </h3>
            )}
            {(index === 0 || view === "all") && <ColumnTitles lane={section.lane} />}
            <ul className="divide-y divide-slate-100 border-b border-slate-100 last:border-b-0">
              {section.rows.map(product => <ProductRow key={product.id} product={product} lane={section.lane} onCount={onCount} onOpen={onOpen} />)}
            </ul>
          </Fragment>
        ))}
      </section>
    </div>
  );
}

const GRID = "lg:grid lg:grid-cols-[minmax(0,1fr)_8rem_8rem_8rem] lg:items-center lg:gap-4";

function ColumnTitles({ lane }: { lane: Lane }) {
  const titles = lane === "pending" || lane === "skipped" ? ["Ubicación", "Último consumo", "Saldo NOW"] : ["Sistema al contar", "Físico", "Diferencia"];
  return (
    <div aria-hidden className="hidden border-b border-slate-100 px-4 py-2 text-xs text-slate-500 lg:flex lg:gap-4">
      <div className={`flex-1 ${GRID}`}>
        <span>Producto</span>
        {titles.map((title, index) => <span key={title} className={lane === "pending" && index < 2 ? "" : "text-right"}>{title}</span>)}
      </div>
      <span className="w-28" />
    </div>
  );
}

function ProductRow({ product: p, lane, onCount, onOpen }: {
  product: CycleProduct; lane: Lane; onCount: (p: CycleProduct) => void; onOpen: (p: CycleProduct) => void;
}) {
  const uncounted = lane === "pending" || lane === "skipped";
  const age = consumptionAge(p.currentUltimoConsumo);
  const old = (daysSinceConsumption(p.currentUltimoConsumo) ?? 0) >= 365;
  return (
    <li className="flex items-center gap-3 px-4 py-2.5 hover:bg-slate-50 lg:gap-4">
      <button type="button" onClick={() => onOpen(p)} aria-label={`Ver detalle de ${p.productName}`} className={`min-w-0 flex-1 rounded text-left ${GRID}`}>
        <span className="block min-w-0">
          <span className="block text-sm font-semibold leading-snug text-slate-900">{p.productName}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
            <span className="font-mono">{p.code}</span>
            {!uncounted && p.countedDate && <span>Contado el {p.countedDate}</span>}
            {p.countParts > 1 && <span>{p.countParts} partes sumadas</span>}
            {p.status === "verified" && <span className="inline-flex items-center gap-1 font-medium text-emerald-700"><CheckCircle2 className="h-3 w-3" />Verificado</span>}
          </span>
          {lane === "recount" && (
            <span className="mt-1 flex items-start gap-1 text-xs font-medium text-amber-800">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />Hubo consumo después del conteo. NOW ahora: {fmt(p.currentQuantity)} {p.unit}
            </span>
          )}
          {/* Celular: los datos van en una línea bajo el nombre */}
          <span className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-600 lg:hidden">
            {uncounted ? <>
              <span>NOW <strong className="font-mono">{fmt(p.currentQuantity)}</strong> {p.unit}</span>
              {p.location && <span>{p.location}</span>}
              <span className={old ? "font-medium text-amber-800" : ""}>{age === "Sin fecha" ? "Sin consumo registrado" : `Consumo: ${age.toLowerCase()}`}</span>
            </> : <>
              <span>Físico <strong className="font-mono">{fmt(p.physicalCount)}</strong> {p.unit}</span>
              {p.difference !== null && Math.abs(p.difference) >= 0.01 && <strong className={`font-mono ${differenceColor(p.difference)}`}>{signed(p.difference)}</strong>}
            </>}
          </span>
        </span>
        {uncounted ? <>
          <span className="hidden truncate text-sm text-slate-600 lg:block" title={p.location ?? undefined}>{p.location || <span className="text-slate-400">Sin ubicación</span>}</span>
          <span className={`hidden text-sm lg:block ${old ? "font-medium text-amber-800" : "text-slate-600"}`} title={p.currentUltimoConsumo ?? undefined}>{age}</span>
          <Quantity value={p.currentQuantity} unit={p.unit} />
        </> : <>
          <Quantity value={systemAtCount(p)} unit={p.unit} />
          <Quantity value={p.physicalCount} unit={p.unit} strong />
          <span className={`hidden text-right font-mono text-sm font-semibold tabular-nums lg:block ${differenceColor(p.difference)}`}>
            {p.difference === null ? "—" : Math.abs(p.difference) < 0.01 ? "0" : signed(p.difference)}
          </span>
        </>}
      </button>
      <span className="flex shrink-0 justify-end lg:w-28">
        {lane === "balanced"
          ? <Button type="button" variant="ghost" size="sm" className="h-10 text-slate-500 lg:h-9" onClick={() => onOpen(p)}>Ver <ChevronRight className="ml-0.5 h-4 w-4" /></Button>
          : <Button type="button" size="sm" variant="outline" aria-label={`${lane === "pending" ? "Contar" : "Recontar"} ${p.productName}`}
            className={`h-10 lg:h-9 ${lane === "pending" ? "border-emerald-600 text-emerald-700 hover:bg-emerald-50 hover:text-emerald-800" : ""}`} onClick={() => onCount(p)}>
            <Target className="mr-1.5 hidden h-4 w-4 sm:block" />{lane === "pending" ? "Contar" : "Recontar"}
          </Button>}
      </span>
    </li>
  );
}

function Quantity({ value, unit, strong = false }: { value: number | null; unit: string; strong?: boolean }) {
  return (
    <span className={`hidden text-right font-mono text-sm tabular-nums lg:block ${strong ? "font-semibold text-slate-900" : "text-slate-600"}`}>
      {value === null ? <span className="text-slate-400">Sin saldo</span> : <>{fmt(value)} <span className="font-sans text-xs text-slate-400">{unit}</span></>}
    </span>
  );
}

// ── Detalle ───────────────────────────────────────────────────────────────────

export function ProductDetailDialog({ product: p, canVerify, verifying, onVerify, onCount, onClose }: {
  product: CycleProduct | null; canVerify: boolean; verifying: boolean;
  onVerify: (p: CycleProduct) => void; onCount: (p: CycleProduct) => void; onClose: () => void;
}) {
  if (!p) return null;
  const lane = laneOf(p);
  const hasCount = p.physicalCount !== null;
  const facts: Array<[string, string]> = [
    ...(hasCount ? [["Contado", `${p.countedDate ?? "sin fecha"}${p.countParts > 1 ? `, suma de ${p.countParts} partes` : ""}`] as [string, string]] : []),
    ["Ubicación", p.location || "Sin ubicación registrada"],
    ["Último consumo", p.currentUltimoConsumo && p.currentUltimoConsumo > "2013-01-01" ? `${p.currentUltimoConsumo} (${consumptionAge(p.currentUltimoConsumo).toLowerCase()})` : "Sin fecha confiable"],
    ["Saldo NOW", p.currentQuantity === null ? "Sin saldo cargado" : `${fmt(p.currentQuantity)} ${p.unit}${p.currentBalanceDate ? `, al ${p.currentBalanceDate}` : ""}`],
    ["Saldo al iniciar el ciclo", p.initialQuantity === null ? "Sin dato" : `${fmt(p.initialQuantity)} ${p.unit}`],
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
        {lane === "recount" && (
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
          <Button className="h-11 bg-emerald-600 hover:bg-emerald-700" onClick={() => onCount(p)}>
            <Target className="mr-2 h-4 w-4" /> {!hasCount ? "Contar" : lane === "recount" ? "Recontar" : "Volver a contar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
