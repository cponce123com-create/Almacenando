/**
 * inventory-pickers.tsx — buscadores del registro de inventario.
 * Un solo componente de búsqueda sirve para productos y ubicaciones: se usa con
 * el dedo o solo con teclado (flechas, Enter, Esc) y marca lo que ya se contó.
 */
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowRight, CheckCircle2, History, MapPin, Search, X } from "lucide-react";
import type { Product } from "./inventory-partials";

export interface CountContext {
  cycle: { id: string; name: string; totalProducts: number; countedProducts: number } | null;
  products: Array<{ productId: string; total: number }>;
  /** De la usada más recientemente a la más antigua. */
  locations: Array<{ locationId: string | null; label: string; products: number; countedAt: string; countedBy: string | null }>;
}

const normalize = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** Sin guiones ni espacios: "c01n1" encuentra C01-N1. */
const compact = (text: string) => normalize(text).replace(/[^a-z0-9]/g, "");

interface PickerItem {
  id: string;
  label: string;
  code?: string;
  /** Otras palabras con las que se puede buscar. */
  keywords?: string;
  /** Encabezado bajo el que aparece. */
  group?: string;
  /** Texto a la derecha: unidad o avance. */
  detail?: string;
  /** Ya tiene conteo. */
  done?: boolean;
  /** La última que se usó. */
  latest?: boolean;
}

interface SearchPickerProps {
  items: PickerItem[];
  value: string;
  /** Texto seleccionado que no está en la lista (ubicación escrita a mano). */
  valueLabel?: string;
  onChange: (id: string) => void;
  /** Si se define, permite usar lo escrito aunque no esté en la lista. */
  onUseText?: (text: string) => void;
  inputId: string;
  label: string;
  placeholder: string;
  emptyText: string;
  /** Resumen del avance, visible sobre la lista. */
  summary?: string;
  pendingFilterLabel: string;
}

export function SearchPicker({
  items, value, valueLabel, onChange, onUseText, inputId, label, placeholder, emptyText, summary, pendingFilterLabel,
}: SearchPickerProps) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [onlyPending, setOnlyPending] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const selected = items.find(item => item.id === value);
  const selectedText = selected?.label ?? valueLabel ?? "";
  const hasDone = items.some(item => item.done);

  const visible = useMemo(() => {
    const words = query.split(/\s+/).map(compact).filter(Boolean);
    return items.filter(item => {
      if (onlyPending && item.done) return false;
      const text = compact(`${item.code ?? ""} ${item.label} ${item.keywords ?? ""}`);
      return words.every(word => text.includes(word));
    });
  }, [items, query, onlyPending]);
  const groupTotals = useMemo(() => {
    const totals = new Map<string, { done: number; total: number }>();
    for (const item of items) {
      if (!item.group) continue;
      const entry = totals.get(item.group) ?? { done: 0, total: 0 };
      totals.set(item.group, { done: entry.done + (item.done ? 1 : 0), total: entry.total + 1 });
    }
    return totals;
  }, [items]);
  const freeText = onUseText && query.trim() && !visible.some(item => normalize(item.label) === normalize(query.trim())) ? query.trim() : "";
  const optionCount = visible.length + (freeText ? 1 : 0);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) { setOpen(false); setQuery(""); }
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  // Al abrir, la lista arranca en lo elegido o en lo último usado.
  useEffect(() => {
    if (!open) return;
    const start = visible.findIndex(item => value ? item.id === value : item.latest);
    setActive(query ? 0 : start);
    if (listRef.current) listRef.current.scrollTop = 0; // el resultado marcado siempre queda a la vista
    if (!query && start >= 0) listRef.current?.querySelector(`[data-index="${start}"]`)?.scrollIntoView?.({ block: "center" });
  // Solo al abrir o cambiar lo que se busca
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, onlyPending]);

  const finish = () => { setQuery(""); setOpen(false); };
  const choose = (index: number) => {
    if (index < visible.length) { const item = visible[index]; if (!item) return; onChange(item.id); }
    else if (freeText) onUseText!(freeText);
    else return;
    finish();
  };
  const move = (step: number) => {
    if (!optionCount) return;
    const next = (Math.max(active, step > 0 ? -1 : 0) + step + optionCount) % optionCount;
    setActive(next);
    listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView?.({ block: "nearest" });
  };

  return (
    <div ref={containerRef} className="relative" data-picker-open={open || undefined}
      // Safari no informa a dónde va el foco al tocar un botón: sin destino no se cierra.
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) { setOpen(false); setQuery(""); } }}>
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
      <input
        ref={inputRef}
        id={inputId}
        type="text"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        autoComplete="off"
        className={`h-11 w-full rounded-md border border-input bg-background pl-9 pr-10 text-base outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring sm:text-sm ${selectedText && !open ? "font-medium text-slate-900" : ""}`}
        placeholder={open && selectedText ? selectedText : placeholder}
        value={open ? query : selectedText}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={event => { setQuery(event.target.value); setOpen(true); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); if (open) move(1); else setOpen(true); }
          else if (event.key === "ArrowUp") { event.preventDefault(); if (open) move(-1); }
          else if (event.key === "Enter") { event.preventDefault(); if (open && active >= 0) choose(active); }
          else if (event.key === "Escape" || event.key === "Tab") finish();
        }}
      />
      {selectedText && (
        <button type="button" aria-label={`Quitar ${label.toLowerCase()}`}
          onClick={() => { onChange(""); setQuery(""); inputRef.current?.focus(); }}
          className="absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center text-slate-400 hover:text-slate-700">
          <X className="h-4 w-4" />
        </button>
      )}
      {open && (
        <div className="absolute z-50 mt-1 w-full overflow-hidden rounded-md border border-slate-200 bg-white shadow-lg">
          {hasDone && (
            <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-3 py-2 text-xs text-slate-600">
              <span>{summary}</span>
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 font-medium">
                <input type="checkbox" checked={onlyPending} onChange={event => setOnlyPending(event.target.checked)} className="h-4 w-4 rounded border-slate-300" />
                {pendingFilterLabel}
              </label>
            </div>
          )}
          <div ref={listRef} id={listId} role="listbox" aria-label={label} className="max-h-64 overflow-y-auto overscroll-contain">
            {optionCount === 0 && <p className="px-4 py-3 text-center text-sm text-slate-500">{emptyText}</p>}
            {visible.map((item, index) => (
              <Fragment key={item.id}>
              {item.group && item.group !== visible[index - 1]?.group && (
                <p role="presentation" className="sticky top-0 z-10 flex justify-between border-b border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600">
                  <span>{item.group}</span>
                  <span className="font-normal">{groupTotals.get(item.group)?.done} de {groupTotals.get(item.group)?.total}</span>
                </p>
              )}
              <button type="button" role="option" id={`${listId}-${index}`} data-index={index}
                aria-selected={item.id === value} tabIndex={-1} onClick={() => choose(index)}
                className={`flex min-h-11 w-full scroll-mt-8 items-center gap-2 border-b border-slate-100 px-3 py-2 text-left text-sm last:border-0 ${
                  item.done ? "bg-emerald-50" : "bg-white"} ${index === active ? "ring-2 ring-inset ring-emerald-500" : "hover:bg-slate-100"}`}>
                {item.done
                  ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
                  : <span className="h-4 w-4 shrink-0 rounded-full border border-slate-300" aria-hidden />}
                <span className="min-w-0 flex-1">
                  {item.code && <span className="mr-2 font-mono text-xs text-slate-500">{item.code}</span>}
                  <span className={item.done ? "text-emerald-900" : "text-slate-800"}>{item.label}</span>
                </span>
                {item.latest && <span className="shrink-0 rounded-full bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white">Última</span>}
                {item.detail && <span className={`shrink-0 text-xs ${item.done ? "font-medium text-emerald-700" : "text-slate-400"}`}>{item.detail}</span>}
              </button>
              </Fragment>
            ))}
            {freeText && (
              <button type="button" role="option" id={`${listId}-${visible.length}`} data-index={visible.length} aria-selected={false} tabIndex={-1}
                onClick={() => choose(visible.length)}
                className={`flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium text-slate-700 ${active === visible.length ? "ring-2 ring-inset ring-emerald-500" : "hover:bg-slate-100"}`}>
                <MapPin className="h-4 w-4 shrink-0 text-slate-400" /> Usar “{freeText}”
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Producto ──────────────────────────────────────────────────────────────────

export function ProductPicker({ products, value, onChange, context }: {
  products: Product[]; value: string; onChange: (id: string) => void; context?: CountContext;
}) {
  const items = useMemo(() => {
    const totals = new Map(context?.products.map(p => [p.productId, p.total]));
    const list = products.map(p => {
      const total = totals.get(p.id);
      return { id: p.id, code: p.code, label: p.name, done: total !== undefined, detail: total === undefined ? p.unit : `${total} ${p.unit}` };
    });
    // Los que faltan van primero.
    return [...list.filter(item => !item.done), ...list.filter(item => item.done)];
  }, [products, context]);
  const done = items.filter(item => item.done).length;
  return (
    <SearchPicker inputId="count-product" label="Producto" placeholder="Buscar por código o nombre..." emptyText="No se encontraron productos"
      items={items} value={value} onChange={onChange} pendingFilterLabel="Solo sin contar" summary={`${done} de ${items.length} contados`} />
  );
}

// ── Ubicación ─────────────────────────────────────────────────────────────────

export interface LocationOption {
  id: string; label: string; parentLocationId: string | null;
  zone: string | null; rack: string | null; shelf: string | null; position: string | null;
}

/** Orden de recorrido: zona, rack, nivel y posición ("Nivel 2" antes que "Nivel 10"). */
export function sortLocations<T extends LocationOption>(locations: T[]): T[] {
  const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
  return [...locations].sort((a, b) => {
    for (const key of ["zone", "rack", "shelf", "position"] as const) {
      const order = collator.compare(a[key] ?? "", b[key] ?? "");
      if (order) return order;
    }
    return collator.compare(a.label, b.label);
  });
}

/** Cruza el catálogo con lo contado: qué está usado, cuál fue la última y cuál sigue. */
export function locationProgress(options: LocationOption[], context?: CountContext) {
  const sorted = sortLocations(options);
  const byLabel = new Map(sorted.map(option => [normalize(option.label), option.id]));
  const used = new Map<string, number>();
  const manual: Array<{ label: string; products: number }> = [];
  let last: { id: string; label: string; countedBy: string | null } | null = null;
  for (const entry of context?.locations ?? []) {
    const id = sorted.some(option => option.id === entry.locationId) ? entry.locationId! : byLabel.get(normalize(entry.label));
    if (id) used.set(id, (used.get(id) ?? 0) + entry.products);
    else if (entry.label) manual.push({ label: entry.label, products: entry.products });
    if (!last && (id || entry.label)) {
      last = { id: id ?? "", label: sorted.find(option => option.id === id)?.label ?? entry.label, countedBy: entry.countedBy };
    }
  }
  // Un nivel con posiciones propias no es un punto del recorrido: se cuentan sus posiciones.
  const parents = new Set(sorted.map(option => option.parentLocationId));
  const stops = sorted.filter(option => !parents.has(option.id));
  const lastIndex = last?.id ? sorted.findIndex(option => option.id === last!.id) : -1;
  const next = last?.id ? stops.find(option => sorted.indexOf(option) > lastIndex && !used.has(option.id)) ?? null : null;
  return { sorted, used, manual, last, next, doneStops: stops.filter(stop => used.has(stop.id)).length, totalStops: stops.length };
}

const MANUAL = "manual:";
const productsLabel = (count: number) => `${count} ${count === 1 ? "producto" : "productos"}`;

export function LocationPicker({ options, context, locationId, location, editing = false, busy = false, onChange }: {
  options: LocationOption[]; context?: CountContext; locationId: string; location: string;
  /** Al editar no se sugieren ubicaciones. */
  editing?: boolean;
  /** Hay un producto a medio contar: no se propone pasar a la siguiente. */
  busy?: boolean;
  onChange: (value: { locationId: string; location: string }) => void;
}) {
  const progress = useMemo(() => locationProgress(options, context), [options, context]);
  const items = useMemo<PickerItem[]>(() => [
    ...progress.sorted.map(option => {
      const count = progress.used.get(option.id);
      return { id: option.id, label: option.label, group: option.zone ?? "Otras",
        keywords: [option.zone, option.rack, option.shelf, option.position].filter(Boolean).join(" "), done: count !== undefined, detail: count === undefined ? undefined : productsLabel(count), latest: progress.last?.id === option.id };
    }),
    ...progress.manual.map(entry => ({
      id: MANUAL + entry.label, label: entry.label, group: "Escritas a mano", done: true, detail: productsLabel(entry.products),
      latest: !progress.last?.id && progress.last?.label === entry.label,
    })),
  ], [progress]);

  const pick = (id: string) => {
    if (id.startsWith(MANUAL)) onChange({ locationId: "", location: id.slice(MANUAL.length) });
    else onChange({ locationId: id, location: progress.sorted.find(option => option.id === id)?.label ?? "" });
  };
  const { last, next } = progress;

  return (
    <div className="space-y-2">
      <SearchPicker inputId="count-location" label="Ubicación" placeholder="Buscar o escribir ubicación..." emptyText="Escribe el nombre de la ubicación"
        items={items} value={locationId || (location ? MANUAL + location : "")} valueLabel={location} onChange={pick}
        onUseText={text => onChange({ locationId: "", location: text })}
        pendingFilterLabel="Solo sin usar" summary={`${progress.doneStops} de ${progress.totalStops} ubicaciones con conteo`} />
      {!editing && last && (!location || (!busy && next && locationId === last.id)) && (
        <div className="flex flex-wrap gap-2">
          {!location && <button type="button" onClick={() => pick(last.id || MANUAL + last.label)}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-left text-xs text-emerald-900 hover:bg-emerald-100">
            <History className="h-3.5 w-3.5 shrink-0" />
            <span>Última: <strong>{last.label}</strong>{last.countedBy ? ` (${last.countedBy})` : ""}</span>
          </button>}
          {next && (
            <button type="button" onClick={() => pick(next.id)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-left text-xs text-slate-800 hover:bg-slate-50">
              <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              <span>Sigue: <strong>{next.label}</strong></span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
