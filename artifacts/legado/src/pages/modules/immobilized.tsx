import { todayPeru } from "@/lib/date";
import { useState, useMemo } from "react";
import { Link } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AppLayout } from "@/components/layout/AppLayout";
import { getAuthHeaders, useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Lock, Plus, Loader2, AlertCircle, Unlock, Trash2, ChevronsUpDown, Check, Clock3, ClipboardCheck, Search, MapPin } from "lucide-react";

interface Product { id: string; code: string; name: string; unit: string; }
interface ImmobilizedRecord {
  id: string; productId: string; quantity: string; reason: string;
  immobilizedDate: string; status: string; notes?: string | null;
  releasedAt?: string | null; registeredBy: string;
}
interface StagnantProduct {
  productId: string; warehouse: string; type: string | null; code: string; name: string; unit: string;
  productStatus: string; balance: string; balanceDate: string; lastMovement: string | null;
  yearsWithoutMovement: number | null; daysWithoutMovement: number | null; sourceLocation: string | null;
  lastInventoryDate: string | null; lastPhysicalCount: string | null;
}
type InactivityFilter = "all" | "unknown" | number;

const api = async (path: string, opts?: RequestInit) => {
  const res = await fetch(path, { ...opts, headers: { ...getAuthHeaders(), ...(opts?.headers ?? {}) } });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error ?? "Error en el servidor"); }
  return res.json();
};

const today = () => todayPeru();

const STATUS_CONFIG: Record<string, { label: string; className: string }> = {
  immobilized: { label: "Inmovilizado", className: "bg-red-100 text-red-700 border-red-200" },
  released: { label: "Liberado", className: "bg-emerald-100 text-emerald-700 border-emerald-200" },
  disposed: { label: "Dispuesto", className: "bg-slate-100 text-slate-600 border-slate-200" },
};

const REASONS = [
  "Calidad no conforme", "Vencimiento próximo", "Contaminación sospechada",
  "Investigación en curso", "Daño en envase", "Cuarentena preventiva", "Otro",
];

function ProductSearchCombobox({
  products, value, onChange,
}: {
  products: Product[]; value: string; onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.toLowerCase();
    if (!q) return products.slice(0, 40);
    return products.filter(p =>
      p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)
    ).slice(0, 40);
  }, [products, query]);

  const selected = products.find(p => p.id === value);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" role="combobox" aria-expanded={open}
          className="w-full justify-between font-normal h-9 text-sm">
          {selected ? (
            <span className="truncate">{selected.code} — {selected.name}</span>
          ) : (
            <span className="text-slate-400">Buscar producto por nombre o código...</span>
          )}
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="Buscar por código o nombre..."
            value={query}
            onValueChange={setQuery}
          />
          <CommandList>
            <CommandEmpty>No se encontraron productos</CommandEmpty>
            <CommandGroup>
              {filtered.map(p => (
                <CommandItem key={p.id} value={p.id} onSelect={() => { onChange(p.id); setOpen(false); setQuery(""); }}>
                  <Check className={`mr-2 h-4 w-4 ${value === p.id ? "opacity-100" : "opacity-0"}`} />
                  <span className="font-mono text-xs text-slate-500 mr-2">{p.code}</span>
                  <span className="truncate">{p.name}</span>
                  <span className="ml-auto text-xs text-slate-400">{p.unit}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export default function ProductosInmovilizadosPage() {
  const { user } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const canWrite = user?.role && ["admin", "supervisor", "operator"].includes(user.role);
  const canManage = user?.role && ["admin", "supervisor"].includes(user.role);

  const [showForm, setShowForm] = useState(false);
  const [releaseTarget, setReleaseTarget] = useState<ImmobilizedRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ImmobilizedRecord | null>(null);
  const [filterStatus, setFilterStatus] = useState("all");
  const [activeView, setActiveView] = useState<"stagnant" | "manual">(() =>
    new URLSearchParams(window.location.search).get("view") === "manual" ? "manual" : "stagnant"
  );
  const [inactivityFilter, setInactivityFilter] = useState<InactivityFilter>("all");
  const [inactivitySearch, setInactivitySearch] = useState("");

  const [form, setForm] = useState({
    productId: "", quantity: "", reason: "", immobilizedDate: today(), status: "immobilized", notes: "",
  });
  const set = (k: keyof typeof form, v: string) => setForm(f => ({ ...f, [k]: v }));

  const { data: products = [] } = useQuery<Product[]>({
    queryKey: ["/api/products"], queryFn: () => api("/api/products?limit=500").then((r: any) => r.data ?? r),
  });
  const { data: records = [], isLoading, isError } = useQuery<ImmobilizedRecord[]>({
    queryKey: ["/api/immobilized"], queryFn: () => api("/api/immobilized"),
  });
  const { data: stagnantProducts = [], isLoading: stagnantLoading, isError: stagnantError } = useQuery<StagnantProduct[]>({
    queryKey: ["/api/immobilized/stagnant-stock", "Q1"],
    queryFn: () => api("/api/immobilized/stagnant-stock"),
  });

  const productMap = useMemo(() => Object.fromEntries(products.map(p => [p.id, p])), [products]);
  const filtered = useMemo(() =>
    filterStatus === "all" ? records : records.filter(r => r.status === filterStatus), [records, filterStatus]);

  const inactivityYears = useMemo(() => [...new Set(stagnantProducts
    .map(product => product.yearsWithoutMovement == null ? null : Number(product.yearsWithoutMovement))
    .filter((years): years is number => years !== null && years >= 1))].sort((a, b) => b - a), [stagnantProducts]);
  const filteredStagnantProducts = useMemo(() => {
    const query = inactivitySearch.trim().toLocaleLowerCase();
    return stagnantProducts
      .filter(product => {
        const years = product.yearsWithoutMovement == null ? null : Number(product.yearsWithoutMovement);
        const matchesAge = inactivityFilter === "all"
          || (inactivityFilter === "unknown" ? years === null : years === inactivityFilter);
        const matchesSearch = !query || `${product.code} ${product.name}`.toLocaleLowerCase().includes(query);
        return matchesAge && matchesSearch;
      })
      .sort((a, b) => {
        const yearsA = a.yearsWithoutMovement == null ? -1 : Number(a.yearsWithoutMovement);
        const yearsB = b.yearsWithoutMovement == null ? -1 : Number(b.yearsWithoutMovement);
        return yearsB - yearsA || a.code.localeCompare(b.code, "es");
      });
  }, [stagnantProducts, inactivityFilter, inactivitySearch]);
  const knownAgeCount = stagnantProducts.filter(product => product.yearsWithoutMovement != null).length;
  const unknownAgeCount = stagnantProducts.length - knownAgeCount;

  const formatDate = (value: string | null | undefined) => {
    if (!value) return "—";
    const [year, month, day] = value.slice(0, 10).split("-");
    return year && month && day ? `${day}/${month}/${year}` : value;
  };
  const switchView = (view: "stagnant" | "manual") => {
    setActiveView(view);
    const params = new URLSearchParams(window.location.search);
    if (view === "manual") params.set("view", "manual");
    else params.delete("view");
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  };

  const createMutation = useMutation({
    mutationFn: (data: typeof form) => api("/api/immobilized", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/immobilized"] });
      qc.invalidateQueries({ queryKey: ["/api/reports/summary"] });
      toast({ title: "Producto inmovilizado", description: "El registro fue guardado exitosamente." });
      setShowForm(false);
      setForm({ productId: "", quantity: "", reason: "", immobilizedDate: today(), status: "immobilized", notes: "" });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const releaseMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      api(`/api/immobilized/${id}`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/immobilized"] });
      toast({ title: "Estado actualizado", description: "El producto fue liberado." });
      setReleaseTarget(null);
    },
    onError: (e: Error) => { toast({ title: "Error", description: e.message, variant: "destructive" }); setReleaseTarget(null); },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/immobilized/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/immobilized"] });
      toast({ title: "Registro eliminado" });
      setDeleteTarget(null);
    },
    onError: (e: Error) => { toast({ title: "Error", description: e.message, variant: "destructive" }); setDeleteTarget(null); },
  });

  const countByStatus = (s: string) => records.filter(r => r.status === s).length;

  return (
    <AppLayout>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-xl bg-orange-100 flex items-center justify-center">
              <Lock className="w-6 h-6 text-orange-600" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">Productos Inmovilizados</h1>
              <p className="text-slate-500 text-sm">Revisión automática de saldos sin movimiento y control de bloqueos</p>
            </div>
          </div>
          {canWrite && activeView === "manual" && (
            <Button onClick={() => setShowForm(true)} className="gap-2 bg-orange-600 hover:bg-orange-700">
              <Plus className="w-4 h-4" /> Registrar bloqueo
            </Button>
          )}
        </div>

        <div className="flex flex-wrap gap-2 rounded-xl border border-slate-100 bg-white p-2">
          <Button variant={activeView === "stagnant" ? "default" : "ghost"} onClick={() => switchView("stagnant")} className="gap-2">
            <Clock3 className="h-4 w-4" /> Sin movimiento ≥ 1 año
            <Badge variant="secondary" className="ml-1">{knownAgeCount}</Badge>
          </Button>
          <Button variant={activeView === "manual" ? "default" : "ghost"} onClick={() => switchView("manual")} className="gap-2">
            <Lock className="h-4 w-4" /> Bloqueos manuales
            <Badge variant="secondary" className="ml-1">{countByStatus("immobilized")}</Badge>
          </Button>
        </div>

        {activeView === "stagnant" ? (
          <section className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {[
                { label: "Productos con antigüedad confirmada", value: knownAgeCount, color: "text-amber-700" },
                { label: "Sin fecha confiable", value: unknownAgeCount, color: "text-slate-700" },
                { label: "Corte de saldo Q1", value: stagnantProducts[0]?.balanceDate ? formatDate(stagnantProducts[0].balanceDate) : "—", color: "text-slate-700" },
              ].map(card => (
                <div key={card.label} className="rounded-xl border border-slate-100 bg-white p-4">
                  <p className="mb-1 text-xs text-slate-500">{card.label}</p>
                  <p className={`text-xl font-bold ${card.color}`}>{card.value}</p>
                </div>
              ))}
            </div>

            <div className="space-y-3 rounded-xl border border-slate-100 bg-white p-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <h2 className="font-semibold text-slate-900">Saldo positivo sin movimiento</h2>
                  <p className="text-xs text-slate-500">Se calcula con el último corte de Q1 y la última fecha confiable de consumo.</p>
                </div>
                <div className="relative w-full lg:max-w-xs">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input value={inactivitySearch} onChange={e => setInactivitySearch(e.target.value)} placeholder="Buscar código o producto" className="pl-9" />
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant={inactivityFilter === "all" ? "default" : "outline"} onClick={() => setInactivityFilter("all")}>
                  Todos ({stagnantProducts.length})
                </Button>
                {inactivityYears.map(years => (
                  <Button key={years} size="sm" variant={inactivityFilter === years ? "default" : "outline"} onClick={() => setInactivityFilter(years)}>
                    {years} {years === 1 ? "año" : "años"} ({stagnantProducts.filter(product => Number(product.yearsWithoutMovement) === years).length})
                  </Button>
                ))}
                {unknownAgeCount > 0 && (
                  <Button size="sm" variant={inactivityFilter === "unknown" ? "default" : "outline"} onClick={() => setInactivityFilter("unknown")}>
                    Sin fecha ({unknownAgeCount})
                  </Button>
                )}
              </div>

              <div className="rounded-lg border border-amber-100 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Los productos sin fecha confiable se muestran aparte; no se les asigna una antigüedad estimada. La fecha provisional 01/01/2013 de NOW se considera sin fecha.
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-slate-100 bg-white">
              {stagnantLoading ? (
                <div className="flex items-center justify-center gap-3 py-16 text-slate-500"><Loader2 className="h-5 w-5 animate-spin" /> Calculando productos con saldo inmovilizado…</div>
              ) : stagnantError ? (
                <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                  <AlertCircle className="h-8 w-8 text-red-400" />
                  <p className="text-sm text-slate-600">No se pudo calcular la lista automática desde el último saldo de Q1.</p>
                </div>
              ) : filteredStagnantProducts.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-16 text-center text-slate-400">
                  <Clock3 className="h-9 w-9" />
                  <p className="text-sm font-medium">No hay productos que coincidan con este filtro</p>
                  <p className="text-xs">Se requieren saldo actual mayor que cero y al menos un año sin movimiento, o una fecha de movimiento no disponible.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <Table className="min-w-[1120px]">
                    <TableHeader>
                      <TableRow className="bg-slate-50">
                        <TableHead>Producto</TableHead>
                        <TableHead className="text-right">Saldo</TableHead>
                        <TableHead>Último movimiento</TableHead>
                        <TableHead>Antigüedad</TableHead>
                        <TableHead>Ubicación del saldo</TableHead>
                        <TableHead>Último conteo</TableHead>
                        <TableHead className="text-right">Acción</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredStagnantProducts.map(product => {
                        const years = product.yearsWithoutMovement == null ? null : Number(product.yearsWithoutMovement);
                        return (
                          <TableRow key={product.productId}>
                            <TableCell className="max-w-[270px]">
                              <p className="truncate text-sm font-medium text-slate-900" title={product.name}>{product.name}</p>
                              <p className="font-mono text-xs text-slate-500">{product.code} · {product.type || "Sin tipo"}</p>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right font-mono font-semibold">{Number(product.balance).toLocaleString("es-PE", { maximumFractionDigits: 3 })} <span className="text-xs font-normal text-slate-500">{product.unit}</span></TableCell>
                            <TableCell className="whitespace-nowrap text-sm">{formatDate(product.lastMovement)}</TableCell>
                            <TableCell>
                              {years === null
                                ? <Badge variant="outline" className="text-slate-600">Sin fecha confiable</Badge>
                                : <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100">{years} {years === 1 ? "año" : "años"}</Badge>}
                              {product.daysWithoutMovement != null && <p className="mt-1 text-xs text-slate-500">{Number(product.daysWithoutMovement).toLocaleString("es-PE")} días</p>}
                            </TableCell>
                            <TableCell className="max-w-[210px] truncate text-sm text-slate-600" title={product.sourceLocation ?? undefined}>
                              {product.sourceLocation ? <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3 shrink-0" />{product.sourceLocation}</span> : "—"}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-sm text-slate-600">
                              {product.lastInventoryDate ? <>{formatDate(product.lastInventoryDate)}{product.lastPhysicalCount != null && <p className="text-xs text-slate-400">Físico: {product.lastPhysicalCount} {product.unit}</p>}</> : <span className="text-slate-400">Sin conteo</span>}
                            </TableCell>
                            <TableCell className="text-right">
                              {canWrite ? (
                                <Button asChild size="sm" className="gap-1.5">
                                  <Link href={`/inventory?productId=${encodeURIComponent(product.productId)}`}><ClipboardCheck className="h-4 w-4" /> Inventariar</Link>
                                </Button>
                              ) : <span className="text-xs text-slate-400">Solo lectura</span>}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
              {!stagnantLoading && !stagnantError && stagnantProducts.length > 0 && (
                <div className="border-t bg-slate-50 px-4 py-2 text-xs text-slate-500">
                  {filteredStagnantProducts.length} de {stagnantProducts.length} productos · Saldo del corte Q1 mostrado; la antigüedad usa el último movimiento confiable.
                </div>
              )}
            </div>
          </section>
        ) : (
          <>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: "Total Registros", val: records.length, color: "text-slate-900" },
            { label: "Inmovilizados", val: countByStatus("immobilized"), color: "text-red-600" },
            { label: "Liberados", val: countByStatus("released"), color: "text-emerald-600" },
            { label: "Dispuestos", val: countByStatus("disposed"), color: "text-slate-500" },
          ].map(s => (
            <div key={s.label} className="bg-white rounded-xl border border-slate-100 p-4">
              <p className="text-xs text-slate-500 mb-1">{s.label}</p>
              <p className={`text-2xl font-bold ${s.color}`}>{s.val}</p>
            </div>
          ))}
        </div>

        <div className="bg-white rounded-xl border border-slate-100 p-4">
          <Select value={filterStatus} onValueChange={setFilterStatus}>
            <SelectTrigger className="w-60">
              <SelectValue placeholder="Filtrar por estado" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos los estados</SelectItem>
              <SelectItem value="immobilized">Inmovilizados</SelectItem>
              <SelectItem value="released">Liberados</SelectItem>
              <SelectItem value="disposed">Dispuestos</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="bg-white rounded-xl border border-slate-100 overflow-hidden">
          {isLoading ? (
            <div className="flex items-center justify-center py-16 gap-3 text-slate-500">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando registros...
            </div>
          ) : isError ? (
            <div className="flex flex-col items-center justify-center py-16 gap-3">
              <AlertCircle className="w-8 h-8 text-red-400" />
              <p className="text-sm text-slate-500">No se pudo cargar la lista</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 gap-3 text-slate-400">
              <Lock className="w-10 h-10" />
              <p className="text-sm font-medium">No hay productos inmovilizados</p>
              {canWrite && filterStatus === "all" && (
                <Button variant="outline" size="sm" onClick={() => setShowForm(true)} className="gap-2 mt-1">
                  <Plus className="w-4 h-4" /> Registrar inmovilización
                </Button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-slate-50">
                    <TableHead className="font-semibold text-slate-600">Producto</TableHead>
                    <TableHead className="font-semibold text-slate-600 text-right w-28">Cantidad</TableHead>
                    <TableHead className="font-semibold text-slate-600">Motivo</TableHead>
                    <TableHead className="font-semibold text-slate-600 w-28">Fecha</TableHead>
                    <TableHead className="font-semibold text-slate-600 w-32">Estado</TableHead>
                    <TableHead className="font-semibold text-slate-600">Notas</TableHead>
                    {canManage && <TableHead className="font-semibold text-slate-600 text-right w-24">Acciones</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map(r => {
                    const product = productMap[r.productId];
                    const cfg = STATUS_CONFIG[r.status] ?? STATUS_CONFIG.immobilized;
                    return (
                      <TableRow key={r.id} className={`hover:bg-slate-50/70 ${r.status === "immobilized" ? "bg-red-50/30" : ""}`}>
                        <TableCell>
                          <p className="font-medium text-slate-900 text-sm">{product?.name ?? r.productId}</p>
                          <p className="text-xs text-slate-400">{product?.code}</p>
                        </TableCell>
                        <TableCell className="text-right font-mono text-sm font-bold text-slate-700">
                          {r.quantity} <span className="text-slate-400 font-normal text-xs">{product?.unit}</span>
                        </TableCell>
                        <TableCell className="text-sm text-slate-600 max-w-48">{r.reason}</TableCell>
                        <TableCell className="text-sm text-slate-600">{r.immobilizedDate}</TableCell>
                        <TableCell>
                          <Badge className={`${cfg.className} hover:${cfg.className} text-xs`}>{cfg.label}</Badge>
                        </TableCell>
                        <TableCell className="text-xs text-slate-500 max-w-40 truncate">{r.notes ?? "—"}</TableCell>
                        {canManage && (
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1">
                              {r.status === "immobilized" && (
                                <Button variant="ghost" size="icon" className="h-7 w-7 text-slate-500 hover:text-emerald-600 hover:bg-emerald-50"
                                  onClick={() => setReleaseTarget(r)} title="Liberar">
                                  <Unlock className="w-3.5 h-3.5" />
                                </Button>
                              )}
                              <Button variant="ghost" size="icon" className="h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50"
                                onClick={() => setDeleteTarget(r)}>
                                <Trash2 className="w-3.5 h-3.5" />
                              </Button>
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
          </>
        )}

        <Dialog open={showForm} onOpenChange={setShowForm}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Lock className="w-5 h-5 text-orange-600" /> Registrar Inmovilización
              </DialogTitle>
            </DialogHeader>
            <form onSubmit={e => { e.preventDefault(); createMutation.mutate(form); }} className="space-y-4">
              <div className="space-y-1.5">
                <Label>Producto *</Label>
                <ProductSearchCombobox
                  products={products}
                  value={form.productId}
                  onChange={v => set("productId", v)}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>Cantidad *</Label>
                  <Input type="number" step="0.01" min="0.01" placeholder="0.00"
                    value={form.quantity} onChange={e => set("quantity", e.target.value)} required />
                </div>
                <div className="space-y-1.5">
                  <Label>Fecha *</Label>
                  <Input type="date" value={form.immobilizedDate}
                    onChange={e => set("immobilizedDate", e.target.value)} required />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>Motivo *</Label>
                <Select value={form.reason} onValueChange={v => set("reason", v)}>
                  <SelectTrigger><SelectValue placeholder="Seleccionar motivo" /></SelectTrigger>
                  <SelectContent>
                    {REASONS.map(r => <SelectItem key={r} value={r}>{r}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Notas adicionales</Label>
                <Input placeholder="Descripción detallada del problema"
                  value={form.notes} onChange={e => set("notes", e.target.value)} />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setShowForm(false)}>Cancelar</Button>
                <Button type="submit"
                  disabled={createMutation.isPending || !form.productId || !form.reason || !form.quantity}
                  className="bg-orange-600 hover:bg-orange-700">
                  {createMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Registrar Inmovilización
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        <AlertDialog open={!!releaseTarget} onOpenChange={o => { if (!o) setReleaseTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>¿Liberar producto?</AlertDialogTitle>
              <AlertDialogDescription>
                Se liberará <strong>{productMap[releaseTarget?.productId ?? ""]?.name}</strong> para uso normal.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction className="bg-emerald-600 hover:bg-emerald-700"
                onClick={() => releaseTarget && releaseMutation.mutate({ id: releaseTarget.id, status: "released" })}>
                {releaseMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />} Liberar
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog open={!!deleteTarget} onOpenChange={o => { if (!o) setDeleteTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>¿Eliminar registro?</AlertDialogTitle>
              <AlertDialogDescription>Se eliminará este registro de inmovilización. No se puede deshacer.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction className="bg-red-600 hover:bg-red-700"
                onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}>
                {deleteMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />} Eliminar
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </AppLayout>
  );
}
