/**
 * Título de columna que ordena al tocarlo y filtra con su botón, como en Excel.
 * En celular los títulos se ven como una fila de botones que se desliza.
 */
import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Filter, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { facetOptions, filterRows, isActive, normalize, type Column, type ColumnFilter, type SortState, type TableView } from "@/lib/table-view";

interface Props<T> {
  column: Column<T>;
  /** Filas que pasan los demás filtros: de ahí salen las opciones. */
  rows: T[];
  sort: SortState;
  filter?: ColumnFilter;
  onSort: (sort: SortState) => void;
  onFilter: (filter: ColumnFilter | undefined) => void;
}

/** Fila de títulos completa. `scope` distingue tablas que comparten el mismo lugar en pantalla. */
export function ColumnHeaders<T>({ scope, columns, rows, table, onChange, children }: {
  scope: string; columns: Column<T>[];
  /** Filas antes de aplicar los filtros de columna. */
  rows: T[];
  table: TableView; onChange: (change: (current: TableView) => TableView) => void;
  /** Títulos adicionales, sin orden ni filtro. */
  children?: React.ReactNode;
}) {
  return (
    <thead className="max-lg:block">
      <tr className="max-lg:flex max-lg:gap-2 max-lg:overflow-x-auto max-lg:border-b max-lg:border-slate-200 max-lg:p-3">
        {columns.map(column => (
          <ColumnHeader key={`${scope}-${column.id}`} column={column} rows={filterRows(rows, columns, table.filters, column.id)}
            sort={table.sort} filter={table.filters[column.id]}
            onSort={sort => onChange(current => ({ ...current, sort }))}
            onFilter={filter => onChange(current => {
              const filters = { ...current.filters };
              if (filter) filters[column.id] = filter; else delete filters[column.id];
              return { ...current, filters };
            })} />
        ))}
        {children}
      </tr>
    </thead>
  );
}

function ColumnHeader<T>({ column, rows, sort, filter, onSort, onFilter }: Props<T>) {
  const [open, setOpen] = useState(false);
  const dir = sort?.id === column.id ? sort.dir : null;
  const filtered = isActive(filter);
  const right = column.align === "right";
  const next: SortState = dir === null ? { id: column.id, dir: "asc" } : dir === "asc" ? { id: column.id, dir: "desc" } : null;

  const changeOpen = (value: boolean) => {
    setOpen(value);
    // Sin nada marcado la lista quedaría vacía: al cerrar se quita ese filtro.
    if (!value && filter?.values?.length === 0) {
      const rest = { ...filter, values: undefined };
      onFilter(isActive(rest) ? rest : undefined);
    }
  };

  return (
    <th scope="col" aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}
      className={`font-normal max-lg:shrink-0 max-lg:rounded-lg max-lg:border lg:sticky lg:top-0 lg:z-10 lg:border-b lg:border-slate-200 lg:bg-slate-50 lg:p-0 ${
        dir || filtered ? "max-lg:border-teal-700 max-lg:bg-teal-50" : "max-lg:border-slate-200 max-lg:bg-white"} ${column.className ?? ""}`}>
      <span className={`flex items-center ${right ? "lg:justify-end" : ""}`}>
        <button type="button" onClick={() => onSort(next)} title={`Ordenar por ${column.title.toLowerCase()}`}
          className={`flex h-10 min-w-0 items-center gap-1 whitespace-nowrap rounded pl-3 pr-1 text-xs hover:text-slate-900 ${dir ? "font-semibold text-teal-800" : "font-medium text-slate-600"}`}>
          {column.title}
          {dir === "asc" && <ArrowUp className="h-3.5 w-3.5" aria-hidden />}{dir === "desc" && <ArrowDown className="h-3.5 w-3.5" aria-hidden />}
        </button>
        <Popover open={open} onOpenChange={changeOpen}>
          <PopoverTrigger asChild>
            <button type="button" aria-label={`Filtrar ${column.title}${filtered ? " (activo)" : ""}`}
              className={`flex h-10 w-9 shrink-0 items-center justify-center rounded lg:h-7 lg:w-6 ${filtered ? "text-teal-800 lg:bg-teal-100" : "text-slate-400 hover:bg-slate-200 hover:text-slate-700"}`}>
              <Filter className={`h-3.5 w-3.5 ${filtered ? "fill-current" : ""}`} />
            </button>
          </PopoverTrigger>
          <PopoverContent align={right ? "end" : "start"} className="w-72 p-0 font-sans" aria-label={`Orden y filtro de ${column.title}`}>
            <div className="border-b border-slate-200 p-1">
              {(["asc", "desc"] as const).map((value, index) => (
                <button key={value} type="button" onClick={() => { onSort({ id: column.id, dir: value }); changeOpen(false); }}
                  className={`flex h-10 w-full items-center gap-2 rounded px-2 text-left text-sm hover:bg-slate-100 lg:h-9 ${dir === value ? "font-semibold text-teal-800" : "text-slate-700"}`}>
                  {value === "asc" ? <ArrowUp className="h-4 w-4" /> : <ArrowDown className="h-4 w-4" />}{column.sortLabels[index]}
                </button>
              ))}
            </div>
            {column.range && <RangeFilter filter={filter} onFilter={onFilter} />}
            {column.facet && <ValueFilter column={column} rows={rows} filter={filter} onFilter={onFilter} onDone={() => setOpen(false)} />}
            <div className="flex justify-end gap-2 border-t border-slate-200 p-2">
              {filtered && <Button type="button" variant="ghost" size="sm" className="mr-auto h-9" onClick={() => { onFilter(undefined); setOpen(false); }}>Quitar filtro</Button>}
              <Button type="button" size="sm" className="h-9" onClick={() => changeOpen(false)}>Listo</Button>
            </div>
          </PopoverContent>
        </Popover>
      </span>
    </th>
  );
}

function ValueFilter<T>({ column, rows, filter, onFilter, onDone }: {
  column: Column<T>; rows: T[]; filter?: ColumnFilter; onFilter: Props<T>["onFilter"]; onDone: () => void;
}) {
  const [search, setSearch] = useState("");
  const options = facetOptions(rows, column, filter?.values);
  const shown = options.filter(option => normalize(option.label).includes(normalize(search.trim())));
  const selected = new Set(filter?.values ?? options.map(option => option.label));
  const all = shown.length > 0 && shown.every(option => selected.has(option.label));
  const some = shown.some(option => selected.has(option.label));

  const apply = (labels: Set<string>) =>
    onFilter(options.every(option => labels.has(option.label)) ? undefined : { ...filter, values: [...labels] });
  const toggle = (labels: string[], checked: boolean) => {
    const result = new Set(selected);
    for (const label of labels) if (checked) result.add(label); else result.delete(label);
    apply(result);
  };
  const only = () => { if (shown.length > 0) { apply(new Set(shown.map(option => option.label))); onDone(); } };

  return (
    <div className="p-2">
      {options.length > 7 && (
        <div className="relative mb-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input className="h-9 pl-8" aria-label={`Buscar en ${column.title}`} placeholder="Buscar..." value={search}
            onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && search.trim()) { e.preventDefault(); only(); } }} />
        </div>
      )}
      {search.trim() && shown.length > 0 && (
        <Button type="button" variant="outline" size="sm" className="mb-1 h-9 w-full" onClick={only}>
          {shown.length === 1 ? "Mostrar solo este" : `Mostrar solo estos ${shown.length}`}
        </Button>
      )}
      {shown.length === 0 ? <p className="px-2 py-4 text-center text-sm text-slate-500">Sin coincidencias</p> : (
        <div className="max-h-60 overflow-y-auto">
          <Option label="(Seleccionar todo)" checked={all ? true : some ? "indeterminate" : false} onChange={() => toggle(shown.map(option => option.label), !all)} />
          {shown.map(option => (
            <Option key={option.label} label={option.label} count={option.count} checked={selected.has(option.label)} onChange={checked => toggle([option.label], checked)} />
          ))}
        </div>
      )}
    </div>
  );
}

function Option({ label, count, checked, onChange }: { label: string; count?: number; checked: boolean | "indeterminate"; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-slate-100 lg:min-h-8">
      <Checkbox checked={checked} onCheckedChange={value => onChange(value === true)} aria-label={label} />
      <span className="min-w-0 flex-1 break-words">{label}</span>
      {count !== undefined && <span className="text-xs tabular-nums text-slate-500">{count}</span>}
    </label>
  );
}

function RangeFilter<T>({ filter, onFilter }: { filter?: ColumnFilter; onFilter: Props<T>["onFilter"] }) {
  const [text, setText] = useState({ min: filter?.min?.toString() ?? "", max: filter?.max?.toString() ?? "" });
  useEffect(() => { if (!filter) setText({ min: "", max: "" }); }, [filter]);
  const change = (key: "min" | "max", value: string) => {
    setText(current => ({ ...current, [key]: value }));
    const parsed = value.trim() === "" ? undefined : Number(value);
    const result = { ...filter, [key]: parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined };
    onFilter(isActive(result) ? result : undefined);
  };
  return (
    <div className="grid grid-cols-2 gap-2 p-3">
      {([["min", "Desde"], ["max", "Hasta"]] as const).map(([key, label]) => (
        <label key={key} className="text-xs text-slate-600">{label}
          <Input type="number" step="any" inputMode="decimal" className="mt-1 h-9" value={text[key]} onChange={e => change(key, e.target.value)} />
        </label>
      ))}
    </div>
  );
}
