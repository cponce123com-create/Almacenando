/** Orden y filtros por columna, como los de una hoja de cálculo. */

export interface Column<T> {
  id: string;
  title: string;
  /** Valor por el que se ordena. Los vacíos (null) van siempre al final. */
  value: (row: T) => string | number | null;
  /** Etiqueta para marcar en la lista del filtro. */
  facet?: (row: T) => string;
  /** Orden de las etiquetas cuando no es el alfabético. */
  facetOrder?: string[];
  /** Lista del filtro de mayor a menor: fechas recientes primero. */
  facetDescending?: boolean;
  /** Filtra entre un mínimo y un máximo. */
  range?: boolean;
  /** Texto de ordenar ascendente y descendente. */
  sortLabels: [string, string];
  align?: "right";
  className?: string;
}
export interface ColumnFilter { values?: string[]; min?: number; max?: number }
export type SortState = { id: string; dir: "asc" | "desc" } | null;
export interface TableView { sort: SortState; filters: Record<string, ColumnFilter> }

export const EMPTY_VIEW: TableView = { sort: null, filters: {} };
export const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
export const normalize = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

export const isActive = (filter: ColumnFilter | undefined) => !!filter && (filter.values !== undefined || filter.min !== undefined || filter.max !== undefined);

function matches<T>(row: T, column: Column<T>, filter: ColumnFilter): boolean {
  if (filter.values && column.facet && !filter.values.includes(column.facet(row))) return false;
  if (filter.min === undefined && filter.max === undefined) return true;
  const value = column.value(row);
  return typeof value === "number" && value >= (filter.min ?? -Infinity) && value <= (filter.max ?? Infinity);
}

/** `except` deja fuera una columna: sus opciones se calculan con los demás filtros, como en Excel. */
export function filterRows<T>(rows: T[], columns: Column<T>[], filters: TableView["filters"], except?: string): T[] {
  const active = columns.filter(column => column.id !== except && isActive(filters[column.id]));
  return active.length === 0 ? rows : rows.filter(row => active.every(column => matches(row, column, filters[column.id]!)));
}

export function sortRows<T>(rows: T[], columns: Column<T>[], sort: SortState, fallback: (a: T, b: T) => number): T[] {
  const column = sort && columns.find(item => item.id === sort.id);
  if (!column) return [...rows].sort(fallback);
  const direction = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = column.value(a), y = column.value(b);
    if (x === null || y === null) return x === y ? fallback(a, b) : x === null ? 1 : -1;
    const order = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
    return order ? order * direction : fallback(a, b);
  });
}

export function facetOptions<T>(rows: T[], column: Column<T>, selected: string[] = []): Array<{ label: string; count: number }> {
  const counts = new Map<string, number>(selected.map(label => [label, 0]));
  for (const row of rows) { const label = column.facet!(row); counts.set(label, (counts.get(label) ?? 0) + 1); }
  const order = column.facetOrder;
  return [...counts].map(([label, count]) => ({ label, count }))
    .sort((a, b) => order ? order.indexOf(a.label) - order.indexOf(b.label) : collator.compare(a.label, b.label) * (column.facetDescending ? -1 : 1));
}

export function describeFilters<T>(columns: Column<T>[], filters: TableView["filters"]): string {
  return columns.filter(column => isActive(filters[column.id])).map(column => {
    const { values, min, max } = filters[column.id]!;
    const parts = [
      values && (values.length > 3 ? `${values.length} valores` : values.join(", ")),
      min !== undefined && `desde ${min}`, max !== undefined && `hasta ${max}`,
    ].filter(Boolean);
    return `${column.title}: ${parts.join(" ")}`;
  }).join("; ");
}
