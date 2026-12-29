import { todayPeru } from "@/lib/date";
import { useState } from "react";
import { useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { AppLayout } from "@/components/layout/AppLayout";
import { getAuthHeaders, useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertCircle, Archive, Calendar, CheckCircle2, ClipboardList, FileSpreadsheet, Loader2, MoreVertical, Plus, RefreshCw, Trash2,
} from "lucide-react";
import { downloadFile } from "@/lib/download";
import { CycleBoard, ProductDetailDialog, type CycleProduct } from "./inventory-cycle-board";
import { exportCountSheetPdf } from "./inventory-cycle-pdf";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface Cycle {
  id: string; warehouse: string; name: string; description?: string | null;
  startDate: string; endDate?: string | null; status: string;
  totalProducts: number; countedProducts: number; withoutMovement: number;
  createdBy: string; createdAt: string;
  stats?: { pending: number; counted: number; verified: number; withoutMovement: number; skipped: number; total: number };
}

interface ProgressResponse {
  cycle: Cycle;
  stats: { pending: number; counted: number; verified: number; consumptionAlert: number; withoutMovement: number; skipped: number; total: number };
  products: CycleProduct[];
}

interface CycleHistoryItem {
  id: string; warehouse: string; name: string; description?: string | null;
  startDate: string; endDate?: string | null;
  totalProducts: number; countedProducts: number; withoutMovement: number;
  closedAt: string | null; createdAt: string;
  closedByName: string | null; pending: number; skipped: number; consumptionAlert: number;
}

interface CycleSummary {
  cycle: Cycle;
  stats: { pending: number; counted: number; verified: number; withoutMovement: number; skipped: number; total: number };
  differences: {
    exactMatch: number; surplus: number; shortage: number; notCounted: number;
    largestDifferences: Array<{ code: string; productName: string; unit: string; initialQuantity: number | null; physicalCount: number | null; difference: number | null }>;
  };
  sessions: Array<{ date: string; productCount: number; recordCount: number }>;
}

interface CloseResult {
  id: string; status: string;
  countedProducts: number; withoutMovement: number;
  pendingProducts: number; skippedProducts: number; consumptionAlerts: number;
  criticalDifferences: Array<{ code: string; productName: string; unit: string; initialQuantity: number | null; physicalCount: number | null; difference: number | null }>;
}

const apiJson = async (path: string, opts?: RequestInit) => {
  const res = await fetch(path, { ...opts, headers: { ...getAuthHeaders(), ...(opts?.headers ?? {}) } });
  if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error ?? "Error en el servidor"); }
  return res.json();
};

const today = () => todayPeru();

export default function InventoryProgressPage() {
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const warehouse = "Q1";
  const canManage = user?.role === "admin" || user?.role === "supervisor";

  const [showCreateCycle, setShowCreateCycle] = useState(false);
  const [showCloseCycle, setShowCloseCycle] = useState(false);
  const [cycleName, setCycleName] = useState("");
  const [cycleDescription, setCycleDescription] = useState("");
  const [selectedCycleIds, setSelectedCycleIds] = useState<Set<string>>(new Set());
  const [showSummaryDialog, setShowSummaryDialog] = useState(false);
  const [summaryCycleId, setSummaryCycleId] = useState<string | null>(null);
  const [closeResult, setCloseResult] = useState<CloseResult | null>(null);
  const [closeOptions, setCloseOptions] = useState({ markPendingAsSkipped: false, exportBeforeClose: false });
  const [selectedProduct, setSelectedProduct] = useState<CycleProduct | null>(null);
  const [showResetDialog, setShowResetDialog] = useState(false);
  const [resetConfirmation, setResetConfirmation] = useState("");
  const warehouseParam = `?warehouse=${warehouse}&type=Q`;

  // Get active cycle
  const { data: activeCycle, isLoading: cycleLoading, error: cycleError } = useQuery<Cycle | null>({
    queryKey: ["active-cycle", warehouse],
    queryFn: () => apiJson(`${BASE}/api/inventory-cycles/active${warehouseParam}`),
  });

  // Todos los productos del ciclo: la búsqueda y los filtros se aplican en pantalla.
  const progressQuery = useQuery<ProgressResponse>({
    queryKey: ["cycle-progress", activeCycle?.id],
    queryFn: () => apiJson(`${BASE}/api/inventory-cycles/${activeCycle!.id}/progress`),
    enabled: !!activeCycle,
    refetchInterval: 30_000,
  });

  // Get history of closed cycles
  const { data: historyData } = useQuery<{ data: CycleHistoryItem[]; total: number }>({
    queryKey: ["cycle-history", warehouse],
    queryFn: () => apiJson(`${BASE}/api/inventory-cycles/history${warehouseParam}&limit=50`),
  });

  // Get cycle summary
  const { data: summaryData } = useQuery<CycleSummary>({
    queryKey: ["cycle-summary", summaryCycleId],
    queryFn: () => apiJson(`${BASE}/api/inventory-cycles/${summaryCycleId}/summary`),
    enabled: !!summaryCycleId,
  });

  // Create cycle mutation
  const createCycleMutation = useMutation({
    mutationFn: () => apiJson(`${BASE}/api/inventory-cycles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        warehouse,
        name: cycleName || `Conteo cíclico ${warehouse} - ${today()}`,
        description: cycleDescription || undefined,
        startDate: today(),
      }),
    }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["active-cycle"] });
      setShowCreateCycle(false);
      setCycleName(""); setCycleDescription("");
      toast({ title: "Ciclo creado", description: `Ciclo iniciado con ${data.totalProducts} productos.` });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const resetInventoryMutation = useMutation({
    mutationFn: () => apiJson(`${BASE}/api/inventory-cycles/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: resetConfirmation }),
    }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["active-cycle"] });
      qc.invalidateQueries({ queryKey: ["cycle-progress"] });
      qc.invalidateQueries({ queryKey: ["cycle-history"] });
      setShowResetDialog(false);
      setResetConfirmation("");
      toast({ title: "Q1 reiniciado", description: data.archiveId
        ? `${data.productCount} químicos cargados. Respaldo guardado: ${data.archiveId}.`
        : `${data.productCount} químicos cargados. No había registros previos que archivar.` });
    },
    onError: (e: Error) => toast({ title: "No se pudo reiniciar", description: e.message, variant: "destructive" }),
  });

  // Close cycle mutation
  const closeCycleMutation = useMutation({
    mutationFn: () => apiJson(`${BASE}/api/inventory-cycles/${activeCycle!.id}/close`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ markPendingAsSkipped: closeOptions.markPendingAsSkipped }),
    }),
    onSuccess: (data: CloseResult) => {
      qc.invalidateQueries({ queryKey: ["active-cycle"] });
      qc.invalidateQueries({ queryKey: ["cycle-progress"] });
      qc.invalidateQueries({ queryKey: ["cycle-history"] });
      setCloseResult(data);
      toast({ title: "Ciclo cerrado", description: `${data.countedProducts} conteados, ${data.withoutMovement} sin movimiento.` });
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // Sync cycle mutation
  const syncCycleMutation = useMutation({
    mutationFn: () => apiJson(`${BASE}/api/inventory-cycles/${activeCycle!.id}/sync`, { method: "POST" }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["active-cycle"] });
      qc.invalidateQueries({ queryKey: ["cycle-progress"] });
      toast({
        title: "Ciclo recalculado",
        description: `${data.synced} actualizados, ${data.added} agregados — ${data.countedProducts} conteados`,
      });
    },
    onError: (e: Error) => toast({ title: "Error al recalcular", description: e.message, variant: "destructive" }),
  });

  // Un supervisor da por bueno el conteo
  const verifyMutation = useMutation({
    mutationFn: (productId: string) => apiJson(`${BASE}/api/inventory-cycles/${activeCycle!.id}/products/${productId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "verified" }),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["cycle-progress"] });
      setSelectedProduct(null);
      toast({ title: "Conteo verificado" });
    },
    onError: (e: Error) => toast({ title: "No se pudo verificar", description: e.message, variant: "destructive" }),
  });

  const progress = progressQuery.data;
  const stats = progress?.stats ?? { pending: 0, counted: 0, verified: 0, consumptionAlert: 0, withoutMovement: 0, skipped: 0, total: 0 };
  const everythingCounted = stats.total > 0 && stats.pending + stats.withoutMovement + stats.consumptionAlert === 0;
  const goCount = (product: CycleProduct) => setLocation(`/inventory?productId=${encodeURIComponent(product.productId)}&warehouse=Q1`);

  const exportCycle = (id: string, name: string) =>
    downloadFile(`${BASE}/api/reports/export/inventory-cycle-progress?cycleId=${id}`, `inventario_${name.replace(/[^a-zA-Z0-9]/g, "_")}.xlsx`);
  const showExportError = (e: unknown) => toast({ title: "Error al exportar", description: (e as Error).message, variant: "destructive" });

  return (
    <AppLayout>
      <div className="space-y-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Conteo Cíclico Q1</h1>
            {activeCycle && <p className="text-sm text-slate-500">{activeCycle.name}, desde el {activeCycle.startDate}</p>}
          </div>
          <div className="flex items-center gap-2 max-sm:w-full">
            {activeCycle && (
              <>
                <Button className="h-10 bg-emerald-600 hover:bg-emerald-700 max-sm:flex-1" onClick={() => setLocation("/inventory?nuevo=1")}>
                  <Plus className="mr-1.5 h-4 w-4" /> Registrar conteo
                </Button>
                <Button variant="outline" className="h-10" onClick={() => exportCycle(activeCycle.id, activeCycle.name).catch(showExportError)}>
                  <FileSpreadsheet className="mr-1.5 h-4 w-4" /> Excel
                </Button>
              </>
            )}
            {canManage && (activeCycle || user?.role === "admin") && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" className="h-10 w-10 p-0" aria-label="Más acciones del ciclo">
                    {syncCycleMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreVertical className="h-4 w-4" />}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  {activeCycle && (
                    <>
                      <DropdownMenuItem className="min-h-10" onSelect={() => syncCycleMutation.mutate()}><RefreshCw className="mr-2 h-4 w-4" /> Recalcular</DropdownMenuItem>
                      <DropdownMenuItem className="min-h-10" onSelect={() => setShowCloseCycle(true)}><Archive className="mr-2 h-4 w-4" /> Cerrar ciclo</DropdownMenuItem>
                    </>
                  )}
                  {activeCycle && user?.role === "admin" && <DropdownMenuSeparator />}
                  {user?.role === "admin" && (
                    <DropdownMenuItem className="min-h-10 text-red-700 focus:text-red-700" onSelect={() => setShowResetDialog(true)}><Trash2 className="mr-2 h-4 w-4" /> Reiniciar Q1</DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </header>

        {activeCycle && everythingCounted && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3">
            <p className="flex items-center gap-2 text-sm text-emerald-900"><CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" /> Ya se contaron todos los productos del ciclo.</p>
            {canManage && <Button size="sm" className="h-10 bg-emerald-600 hover:bg-emerald-700" onClick={() => setShowCloseCycle(true)}>Cerrar ciclo</Button>}
          </div>
        )}

        {/* Loading / Error states for active cycle */}
        {cycleLoading && (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
          </div>
        )}

        {cycleError && (
          <div className="flex items-center gap-2 text-red-600 bg-red-50 p-4 rounded-lg">
            <AlertCircle className="w-5 h-5" />
            <span>Error al cargar el ciclo activo</span>
          </div>
        )}

        {!cycleLoading && !cycleError && !activeCycle && (
          <div className="flex flex-col items-center justify-center py-16 gap-4 text-slate-400">
            <ClipboardList className="w-12 h-12 opacity-30" />
            <p className="text-sm font-medium">No hay un ciclo de inventario activo</p>
            <p className="text-xs text-slate-400 text-center max-w-md">
              Crea un ciclo para empezar a rastrear el progreso de tu inventario físico.
              El sistema cargará automáticamente los químicos activos tipo Q de Q1,
              tomará su saldo NOW como referencia y ordenará el trabajo por último consumo real.
            </p>
            {canManage && <Button onClick={() => setShowCreateCycle(true)} className="mt-2">
              <Plus className="w-4 h-4 mr-1.5" /> Iniciar Ciclo de Inventario
            </Button>}
          </div>
        )}

        {activeCycle && (
          progressQuery.isError && !progress ? (
            <div className="flex flex-wrap items-center gap-3 rounded-xl bg-red-50 p-4 text-sm text-red-700">
              <AlertCircle className="h-5 w-5" /> No se pudieron cargar los productos del ciclo.
              <Button size="sm" variant="outline" onClick={() => progressQuery.refetch()}>Reintentar</Button>
            </div>
          ) : !progress ? (
            <div className="space-y-4" aria-busy="true" aria-label="Cargando productos del ciclo">
              <div className="h-48 animate-pulse rounded-xl border border-slate-200 bg-white" />
              <div className="h-96 animate-pulse rounded-xl border border-slate-200 bg-white" />
            </div>
          ) : (
            <CycleBoard products={progress.products} onCount={goCount} onOpen={setSelectedProduct} onExportPdf={exportCountSheetPdf} />
          )
        )}

        {/* ── Ciclos Anteriores ── */}
        {historyData && historyData.data.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Archive className="w-5 h-5 text-slate-500" />
                <h2 className="text-sm font-bold text-slate-700">Ciclos Anteriores</h2>
                <span className="text-xs text-slate-400">({historyData.total} cerrados)</span>
              </div>
              {selectedCycleIds.size >= 2 && (
                <Button size="sm" variant="outline" className="border-blue-300 text-blue-700"
                  onClick={() => downloadFile(`${BASE}/api/reports/export/consolidated-cycles`, `inventario_consolidado_${selectedCycleIds.size}_ciclos.xlsx`, {
                    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cycleIds: Array.from(selectedCycleIds) }),
                  }).catch(showExportError)}>
                  <FileSpreadsheet className="w-4 h-4 mr-1.5" />
                  Exportar Combinado ({selectedCycleIds.size})
                </Button>
              )}
            </div>
            <div className="divide-y divide-slate-100">
              {historyData.data.map(hc => (
                <div key={hc.id} className="px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-1 hover:bg-slate-50/50 transition-colors">
                  <input
                    type="checkbox"
                    aria-label={`Seleccionar ${hc.name} para combinar`}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    checked={selectedCycleIds.has(hc.id)}
                    onChange={(e) => {
                      const next = new Set(selectedCycleIds);
                      e.target.checked ? next.add(hc.id) : next.delete(hc.id);
                      setSelectedCycleIds(next);
                    }}
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-slate-900">{hc.name}</p>
                    <p className="text-xs text-slate-500">
                      {hc.totalProducts} productos · {hc.countedProducts} conteados
                      {hc.withoutMovement > 0 && <span> · {hc.withoutMovement} sin movimiento</span>}
                      {hc.pending > 0 && <span className="text-amber-600"> · {hc.pending} pendientes</span>}
                      {hc.skipped > 0 && <span> · {hc.skipped} omitidos</span>}
                      {hc.consumptionAlert > 0 && <span className="text-red-600"> · {hc.consumptionAlert} con consumo posterior</span>}
                      {hc.closedByName && <span> · Cerrado por {hc.closedByName}</span>}
                      {hc.endDate && <span> · {hc.endDate}</span>}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button variant="ghost" size="sm" className="h-7 text-xs"
                      onClick={() => { setSummaryCycleId(hc.id); setShowSummaryDialog(true); }}>
                      Ver Resumen
                    </Button>
                    <Button variant="ghost" size="sm" className="h-7 text-xs"
                      onClick={() => exportCycle(hc.id, hc.name).catch(showExportError)}>
                      <FileSpreadsheet className="w-3.5 h-3.5 mr-1" /> Exportar
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <ProductDetailDialog product={selectedProduct} canVerify={canManage} canUpdateBalance={canManage} verifying={verifyMutation.isPending}
        onVerify={product => verifyMutation.mutate(product.productId)} onCount={goCount} onClose={() => setSelectedProduct(null)} />

      {/* Safe Q1 reset: archive first, then create the clean board */}
      <AlertDialog open={showResetDialog} onOpenChange={open => { if (!open) { setShowResetDialog(false); setResetConfirmation(""); } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-red-700">Reiniciar los inventarios de Q1</AlertDialogTitle>
            <AlertDialogDescription>
              Se retirarán del módulo los registros físicos, rondas y ciclos de Q1. Antes se guardará una copia permanente con sus conteos y cajas; el maestro de productos y los saldos NOW no se modifican. Al terminar se creará un tablero nuevo con los productos activos tipo Q de Q1.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label>Escribe <strong>REINICIAR Q1</strong> para confirmar</Label>
            <Input value={resetConfirmation} onChange={e => setResetConfirmation(e.target.value)} placeholder="REINICIAR Q1" autoComplete="off" />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={resetInventoryMutation.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button variant="destructive" disabled={resetConfirmation !== "REINICIAR Q1" || resetInventoryMutation.isPending}
                onClick={e => { e.preventDefault(); resetInventoryMutation.mutate(); }}>
                {resetInventoryMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Guardar respaldo y reiniciar
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Create cycle dialog */}
      <Dialog open={showCreateCycle} onOpenChange={o => { if (!o) { setShowCreateCycle(false); setCycleName(""); setCycleDescription(""); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ClipboardList className="w-5 h-5 text-blue-600" /> Iniciar Ciclo de Inventario
            </DialogTitle>
            <DialogDescription className="sr-only">Configura el nombre y la descripción del nuevo ciclo de conteo.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Nombre del ciclo</Label>
              <Input
                value={cycleName}
                onChange={e => setCycleName(e.target.value)}
                placeholder={`Conteo cíclico ${warehouse} - ${today()}`}
              />
            </div>
            <div>
              <Label>Descripción (opcional)</Label>
              <Textarea
                value={cycleDescription}
                onChange={e => setCycleDescription(e.target.value)}
                placeholder="Ej: Inventario de fin de mes - Junio 2026"
                rows={2}
              />
            </div>
            <div className="bg-blue-50 rounded-lg p-3 text-xs text-blue-700">
              <p className="font-semibold mb-1">¿Qué pasará?</p>
              <ul className="space-y-1">
                <li>• Se cargarán los productos activos tipo Q del almacén Q1</li>
                <li>• Se priorizará por último consumo: 3, 6, 9 y 12+ meses</li>
                <li>• Al registrar un conteo, el saldo físico se comparará con el saldo NOW</li>
                <li>• Un consumo posterior devolverá el producto a la columna de alerta</li>
              </ul>
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => { setShowCreateCycle(false); setCycleName(""); setCycleDescription(""); }}
              disabled={createCycleMutation.isPending}>Cancelar</Button>
            <Button onClick={() => createCycleMutation.mutate()} disabled={createCycleMutation.isPending}
              className="bg-blue-600 hover:bg-blue-700">
              {createCycleMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Iniciar Ciclo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Close cycle enhanced dialog */ }
      <Dialog open={showCloseCycle} onOpenChange={o => { if (!o) { setShowCloseCycle(false); setCloseResult(null); setCloseOptions({ markPendingAsSkipped: false, exportBeforeClose: false }); } }} >
        <DialogContent className="max-w-lg">
          {closeResult ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-emerald-700">
                  <CheckCircle2 className="w-5 h-5" /> Ciclo cerrado exitosamente
                </DialogTitle>
                <DialogDescription className="sr-only">Resumen de los productos incluidos en el ciclo que acaba de cerrarse.</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="bg-blue-50 rounded-lg p-3">
                    <p className="text-lg font-bold text-blue-700">{closeResult.countedProducts}</p>
                    <p className="text-xs text-blue-600">Conteados</p>
                  </div>
                  <div className="bg-slate-100 rounded-lg p-3">
                    <p className="text-lg font-bold text-slate-700">{closeResult.withoutMovement}</p>
                    <p className="text-xs text-slate-600">Sin Movimiento</p>
                  </div>
                  <div className="bg-amber-50 rounded-lg p-3">
                    <p className="text-lg font-bold text-amber-700">{closeResult.pendingProducts}</p>
                    <p className="text-xs text-amber-600">Pendientes</p>
                  </div>
                </div>
                {(closeResult.skippedProducts > 0 || closeResult.consumptionAlerts > 0) && (
                  <p className="text-xs text-slate-600">
                    {closeResult.skippedProducts > 0 && `${closeResult.skippedProducts} omitidos. `}
                    {closeResult.consumptionAlerts > 0 && `${closeResult.consumptionAlerts} quedaron con consumo posterior al conteo.`}
                  </p>
                )}
                {closeResult.criticalDifferences && closeResult.criticalDifferences.length > 0 && (
                  <div>
                    <p className="text-xs font-bold text-red-600 mb-2">
                      ⚠️ Diferencias críticas detectadas ({closeResult.criticalDifferences.length}):
                    </p>
                    <div className="max-h-32 overflow-y-auto space-y-1">
                      {closeResult.criticalDifferences.map((d, i) => (
                        <div key={i} className="flex items-center gap-2 text-xs bg-red-50 rounded px-3 py-1.5">
                          <span className="font-mono font-semibold text-slate-600">{d.code}</span>
                          <span className="flex-1 truncate text-slate-700">{d.productName}</span>
                          <span className={`font-mono font-bold ${(d.difference ?? 0) > 0 ? "text-blue-600" : "text-red-600"}`}>
                            {(d.difference ?? 0) > 0 ? "+" : ""}{d.difference?.toFixed(2)} {d.unit}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <Button className="w-full" onClick={() => { setShowCloseCycle(false); setCloseResult(null); }}>
                  Cerrar
                </Button>
              </div>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2 text-amber-700">
                  <Archive className="w-5 h-5" /> Cerrar Ciclo de Inventario
                </DialogTitle>
                <DialogDescription className="sr-only">Confirma cómo tratar los productos pendientes antes de cerrar el ciclo.</DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="text-sm text-slate-600">
                  <p className="font-semibold mb-2">Resumen final:</p>
                  <div className="grid grid-cols-3 gap-2 text-center mb-3">
                    <div className="bg-blue-50 rounded-lg p-3">
                      <p className="text-lg font-bold text-blue-700">{stats.counted + stats.verified}</p>
                      <p className="text-xs text-blue-600">Conteados</p>
                    </div>
                    <div className="bg-slate-100 rounded-lg p-3">
                      <p className="text-lg font-bold text-slate-700">{stats.withoutMovement}</p>
                      <p className="text-xs text-slate-600">Sin Movimiento</p>
                    </div>
                    <div className="bg-amber-50 rounded-lg p-3">
                      <p className="text-lg font-bold text-amber-700">{stats.pending}</p>
                      <p className="text-xs text-amber-600">Pendientes</p>
                    </div>
                  </div>
                  {stats.pending > 0 && (
                    <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-700 mb-3">
                      <p className="font-medium">⚠️ Quedan {stats.pending} productos pendientes.</p>
                    </div>
                  )}
                  {stats.consumptionAlert > 0 && (
                    <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 mb-3">
                      <p className="font-medium">{stats.consumptionAlert} productos tuvieron consumo después del conteo y siguen sin recontar.</p>
                    </div>
                  )}
                  <p className="text-xs text-slate-500">Al cerrar, los conteos de este ciclo quedan fijos: ya no se editan ni se borran.</p>
                </div>
                <div className="space-y-2 border-t border-slate-100 pt-3">
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      className="w-4 h-4 rounded border-slate-300 text-blue-600"
                      checked={closeOptions.markPendingAsSkipped}
                      onChange={e => setCloseOptions(prev => ({ ...prev, markPendingAsSkipped: e.target.checked }))}
                      disabled={stats.pending === 0}
                    />
                    <div>
                      <p className="text-sm font-medium text-slate-700">Marcar pendientes como "Saltados"</p>
                      <p className="text-xs text-slate-400">Los {stats.pending} productos pendientes quedarán registrados como omitidos</p>
                    </div>
                  </label>
                  <label className="flex items-center gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      className="w-4 h-4 rounded border-slate-300 text-blue-600"
                      checked={closeOptions.exportBeforeClose}
                      onChange={e => setCloseOptions(prev => ({ ...prev, exportBeforeClose: e.target.checked }))}
                    />
                    <div>
                      <p className="text-sm font-medium text-slate-700">Exportar resultados a Excel antes de cerrar</p>
                      <p className="text-xs text-slate-400">Descargará automáticamente el archivo .xlsx con los resultados</p>
                    </div>
                  </label>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setShowCloseCycle(false)}
                  disabled={closeCycleMutation.isPending}>Cancelar</Button>
                <Button className="bg-amber-600 hover:bg-amber-700"
                  onClick={async () => {
                    if (closeOptions.exportBeforeClose && activeCycle) {
                      // Si el Excel falla no se cierra: la persona pidió tenerlo antes.
                      try { await exportCycle(activeCycle.id, activeCycle.name); } catch (e) { showExportError(e); return; }
                    }
                    closeCycleMutation.mutate();
                  }}
                  disabled={closeCycleMutation.isPending}
                >
                  {closeCycleMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  Cerrar Ciclo
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Summary dialog */}
      <Dialog open={showSummaryDialog} onOpenChange={o => { if (!o) { setShowSummaryDialog(false); setSummaryCycleId(null); } }}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ClipboardList className="w-5 h-5 text-blue-600" />
              {summaryData ? summaryData.cycle.name : "Resumen del Ciclo"}
            </DialogTitle>
            <DialogDescription className="sr-only">Resumen del estado, los conteos y las diferencias del ciclo seleccionado.</DialogDescription>
          </DialogHeader>
          {!summaryData ? (
            <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
          ) : (
            <div className="space-y-4">
              {/* Stats */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {[
                  { label: "Conteados", value: summaryData.stats.counted + summaryData.stats.verified, color: "text-blue-700", bg: "bg-blue-50" },
                  { label: "Sin Movimiento", value: summaryData.stats.withoutMovement, color: "text-slate-600", bg: "bg-slate-100" },
                  { label: "Pendientes", value: summaryData.stats.pending, color: "text-amber-600", bg: "bg-amber-50" },
                  { label: "Saltados", value: summaryData.stats.skipped, color: "text-red-600", bg: "bg-red-50" },
                  { label: "Total", value: summaryData.stats.total, color: "text-slate-900", bg: "bg-slate-50" },
                  { label: "Diferencia Exacts", value: summaryData.differences.exactMatch, color: "text-emerald-600", bg: "bg-emerald-50" },
                ].map(s => (
                  <div key={s.label} className={`${s.bg} rounded-lg px-3 py-2.5 text-center`}>
                    <p className={`text-lg font-bold ${s.color}`}>{s.value}</p>
                    <p className="text-xs text-slate-500">{s.label}</p>
                  </div>
                ))}
              </div>

              {/* Balance */}
              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="bg-blue-50 rounded-lg p-2">
                  <span className="font-bold text-blue-700">{summaryData.differences.surplus}</span>
                  <p className="text-blue-600">Sobrantes</p>
                </div>
                <div className="bg-red-50 rounded-lg p-2">
                  <span className="font-bold text-red-700">{summaryData.differences.shortage}</span>
                  <p className="text-red-600">Faltantes</p>
                </div>
                <div className="bg-slate-100 rounded-lg p-2">
                  <span className="font-bold text-slate-700">{summaryData.differences.notCounted}</span>
                  <p className="text-slate-600">Sin conteo</p>
                </div>
              </div>

              {/* Sessions */}
              {summaryData.sessions.length > 0 && (
                <div>
                  <p className="text-xs font-bold text-slate-600 mb-2 uppercase tracking-wider">Sesiones</p>
                  <div className="space-y-1">
                    {summaryData.sessions.map(s => (
                      <div key={s.date} className="flex items-center gap-3 bg-slate-50 rounded-lg px-3 py-2 text-sm">
                        <Calendar className="w-4 h-4 text-slate-400" />
                        <span className="font-semibold text-slate-700">{s.date}</span>
                        <span className="text-slate-500">{s.productCount} productos</span>
                        <span className="text-slate-400">{s.recordCount} registros</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Largest differences */}
              {summaryData.differences.largestDifferences.length > 0 && (
                <div>
                  <p className="text-xs font-bold text-slate-600 mb-2 uppercase tracking-wider">
                    Mayores diferencias ({summaryData.differences.largestDifferences.length})
                  </p>
                  <div className="space-y-1">
                    {summaryData.differences.largestDifferences.map((d, i) => (
                      <div key={i} className="flex items-center gap-2 text-xs bg-slate-50 rounded px-3 py-1.5">
                        <span className="font-mono font-semibold text-slate-500">{d.code}</span>
                        <span className="flex-1 truncate">{d.productName}</span>
                        <span className={`font-mono font-bold ${(d.difference ?? 0) > 0 ? "text-blue-600" : "text-red-600"}`}>
                          {(d.difference ?? 0) > 0 ? "+" : ""}{d.difference?.toFixed(2)} {d.unit}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setShowSummaryDialog(false); setSummaryCycleId(null); }}>Cerrar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}
