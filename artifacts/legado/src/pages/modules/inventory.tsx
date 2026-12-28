import { useState, useMemo, useRef, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AppLayout } from '@/components/layout/AppLayout';
import { useAuth } from '@/hooks/use-auth';
import { getAuthHeaders } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { photoSrc } from '@/lib/photo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ClipboardList, Plus, Trash2, Loader2, AlertCircle, TrendingUp, TrendingDown, Minus, Camera, Eye, Box, X, MapPin, Upload, Download, FileSpreadsheet, Search, Pencil, ScanLine, Copy, ChevronDown, CheckCircle2 } from 'lucide-react';

import {
  WAREHOUSES, NUM_BOXES, EMPTY_PRODUCTS, EMPTY_BALANCES, today, emptyBoxes, newBox, newRequestId, sinMovimiento, apiJson, apiForm,
  TARE_PRESETS, COLORANT_TARE, isColorantCode, calcNetWeight,
  BarcodeScanner, PhotoViewer, CoverageStats, BoxesDialog, ConteoPrevio,
  type CountMode, type ProductCount, type Product, type InventoryRecord, type InventoryStats, type BalanceRecord, type BoxEntry,
} from './inventory-partials';
import { LocationPicker, ProductPicker, type CountContext } from './inventory-pickers';

const MAX_BOXES = 50;
const DRAFT_KEY = "inventory_draft";
/** Lo que se recupera si la página se refresca a mitad de un conteo nuevo. */
interface CountDraft {
  warehouse: string; requestId: string; form: CountForm; boxes: BoxEntry[]; confirmZero: boolean; countMode: CountMode | null;
}
interface CountForm {
  productId: string; recordDate: string; previousBalance: string;
  location: string; locationId: string; responsible: string; missingLabel: boolean; notes: string;
}
const emptyForm = (): CountForm => ({ productId: "", recordDate: today(), previousBalance: "", location: "", locationId: "", responsible: "", missingLabel: false, notes: "" });
/** Solo se reintenta si no hubo respuesta; un rechazo del servidor no cambia por insistir. */
const retryNetworkOnly = (failures: number, error: Error) => failures < 2 && error instanceof TypeError;
/**
 * Lleva el cursor a un campo. Si ya existe, el salto es inmediato: con un salto
 * tardío, "20 Enter 15.5" escrito rápido quedaría como 2015.5 en la misma caja.
 */
const focusField = (id: string) => {
  const field = document.getElementById(id);
  if (field) field.focus();
  else setTimeout(() => document.getElementById(id)?.focus(), 0);
};
const boxTare = (box: BoxEntry) => box.tare === "otro" ? box.customTare ?? "" : box.tare;

interface InventoryLocation {
  id: string; warehouse: string; zone: string | null; rack: string | null;
  shelf: string | null; position: string | null; type: string;
  parentLocationId: string | null; isActive: boolean; mapLabel?: string | null;
}
function inventoryLocationLabel(location: InventoryLocation): string {
  if (location.mapLabel?.trim()) return location.mapLabel.trim();
  const parts = [location.zone, location.rack, location.shelf, location.position]
    .map(value => value?.trim()).filter((value): value is string => Boolean(value));
  const uniqueParts = parts.filter((part, index) => parts.findIndex(value => value.toLocaleLowerCase() === part.toLocaleLowerCase()) === index);
  const path = uniqueParts.join(" / ") || location.mapLabel?.trim() || location.type;
  const typeLabel: Record<string, string> = { warehouse: "Almacén", zone: "Zona", rack: "Rack", shelf: "Nivel", position: "Ubicación", pallet: "Pallet" };
  return `${path} · ${typeLabel[location.type] ?? "Ubicación"}`;
}
async function fetchAllPages<T>(path: string, limit = 500): Promise<T[]> {
  const separator = path.includes("?") ? "&" : "?";
  const first = await apiJson(`${path}${separator}limit=${limit}&page=1`) as { data?: T[]; total?: number } | T[];
  const results = Array.isArray(first) ? [...first] : [...(first.data ?? [])];
  const total = Array.isArray(first) ? results.length : Number(first.total ?? results.length);
  for (let page = 2; results.length < total; page++) {
    const next = await apiJson(`${path}${separator}limit=${limit}&page=${page}`) as { data?: T[] } | T[];
    const data = Array.isArray(next) ? next : next.data ?? [];
    if (!data.length) break;
    results.push(...data);
  }
  return results;
}
export default function TomaDeInventarioPage() {
  const { user } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const canWrite = user?.role && ["admin", "supervisor", "operator"].includes(user.role);
  const canDelete = user?.role && ["admin", "supervisor"].includes(user.role);

  const [selectedWarehouse, setSelectedWarehouse] = useState<string>("Q1");
  const [showForm, setShowForm] = useState(false);
  const [editRecordId, setEditRecordId] = useState<string | null>(null);
  const [manualPhysicalCount, setManualPhysicalCount] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<InventoryRecord | null>(null);
  const [viewBoxesRecord, setViewBoxesRecord] = useState<InventoryRecord | null>(null);
  const [filterProduct, setFilterProduct] = useState("all");
  // Start with the complete history visible. Users can opt into the current
  // round/today filter when they need a smaller working set.
  const [showCurrentRoundOnly, setShowCurrentRoundOnly] = useState(false);
  const [viewPhoto, setViewPhoto] = useState<string | null>(null);
  const [showScanner, setShowScanner] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounce de 300ms para la búsqueda (evita lag en móvil)
  useEffect(() => {
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => setDebouncedSearch(searchTerm), 300);
    return () => { if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current); };
  }, [searchTerm]);

  // Form state
  const [form, setForm] = useState<CountForm>(emptyForm);
  const [requestId, setRequestId] = useState(newRequestId);
  const [confirmZero, setConfirmZero] = useState(false);
  // null = todavía no elige; se usa lo que corresponda según el ciclo.
  const [countMode, setCountMode] = useState<CountMode | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [bulkCount, setBulkCount] = useState("");
  const [bulkWeight, setBulkWeight] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [lastSaved, setLastSaved] = useState<{ name: string; unit: string; count: number } | null>(null);
  const [boxes, setBoxes] = useState<BoxEntry[]>(emptyBoxes());
  const [boxPhotos, setBoxPhotos] = useState<(File | null)[]>(Array(NUM_BOXES).fill(null));
  const [boxPreviews, setBoxPreviews] = useState<(string | null)[]>(Array(NUM_BOXES).fill(null));
  const fileRef0 = useRef<HTMLInputElement>(null);
  const fileRef1 = useRef<HTMLInputElement>(null);
  const fileRef2 = useRef<HTMLInputElement>(null);
  const fileRef3 = useRef<HTMLInputElement>(null);
  const fileRef4 = useRef<HTMLInputElement>(null);
  const fileRefs = [fileRef0, fileRef1, fileRef2, fileRef3, fileRef4];

  // ── Import state ───────────────────────────────────────────────────────────
  const importFileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ inserted: number; errors: Array<{ row: number; code: string; error: string }>; total: number; data: Array<{ code: string; productName: string; quantity: string }> } | null>(null);
  const [showImportResult, setShowImportResult] = useState(false);

  const handleTemplate = async () => {
    try {
      const res = await fetch("/api/inventory/template", { headers: getAuthHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "No se pudo descargar la plantilla");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = "plantilla_inventario.xlsx";
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast({ title: "Error al descargar", description: (err as Error).message, variant: "destructive" });
    }
  };

  /** Actualiza el historial, las estadísticas y el tablero del ciclo. */
  const refreshCounts = () => {
    for (const key of [
      "/api/inventory", "/api/inventory/stats", "/api/inventory/product-count", "/api/inventory/count-context", "/api/reports/summary", "/api/locations",
      "active-cycle", "cycle-progress",
    ]) void qc.invalidateQueries({ queryKey: [key] });
  };

  const warnLostPhotos = (saved: { photoWarnings?: number }) => {
    if (!saved.photoWarnings) return;
    toast({
      title: `${saved.photoWarnings === 1 ? "1 foto no se guardó" : `${saved.photoWarnings} fotos no se guardaron`}`,
      description: "El peso sí quedó registrado. Abre el conteo y vuelve a tomar la foto.",
      variant: "destructive", duration: 12000,
    });
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const token = getAuthHeaders()?.Authorization?.replace("Bearer ", "") ?? "";
      const baseUrl = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
      const formData = new FormData();
      formData.append("file", file);
      formData.append("warehouse", selectedWarehouse);
      const res = await fetch(`${baseUrl}/api/inventory/import`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Error al importar", description: data.error ?? "Error desconocido", variant: "destructive" });
        return;
      }
      setImportResult(data);
      setShowImportResult(true);
      refreshCounts();
      toast({ title: "Importación completada", description: `${data.inserted} registros creados, ${data.replaced ?? 0} conteos anteriores reemplazados, ${data.errors?.length ?? 0} errores` });
    } catch (err) {
      toast({ title: "Error al importar", description: String(err), variant: "destructive" });
    } finally {
      setImporting(false);
      if (importFileRef.current) importFileRef.current.value = "";
    }
  };

  /** Elegir producto: empieza un envío nuevo y pasa al peso. */
  const selectProduct = (id: string) => {
    setField("productId", id);
    setCountMode(null);
    setRequestId(newRequestId());
    if (id) focusField("box-weight-0");
  };

  const clearDraft = () => { try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ } };

  const setField = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) =>
    setForm(f => ({ ...f, [k]: v }));

  const updateBox = (i: number, key: keyof BoxEntry, val: string) => {
    setBoxes(prev => prev.map((b, idx) => idx === i ? { ...b, [key]: val } : b));
  };

  // La primera caja sale sin tara; las siguientes repiten la que se eligió en la anterior.
  const likeLastBox = (weight = ""): BoxEntry => {
    const last = boxes[boxes.length - 1];
    return { ...newBox(), weight, tare: last?.tare || "0", customTare: last?.customTare ?? "" };
  };

  const addBox = () => {
    setBoxes(prev => [...prev, likeLastBox()]);
    setBoxPhotos(prev => [...prev, null]);
    setBoxPreviews(prev => [...prev, null]);
  };

  /** Enter en un peso: siguiente caja; en la última vacía, al botón de guardar. */
  const goToNextBox = (index: number) => {
    if (!(Number(boxes[index]?.weight) > 0)) { if (!editRecordId) focusField("save-and-next"); return; }
    if (index === boxes.length - 1) {
      if (boxes.length >= MAX_BOXES) return;
      flushSync(addBox); // la caja nueva tiene que existir antes de mover el cursor
    }
    focusField(`box-weight-${index + 1}`);
  };

  // ── Varias cajas iguales (20 sacos de 25 kg) ──────────────────────────────
  const isBoxUsed = (box: BoxEntry, index: number) => Boolean(box.weight || box.lot.trim() || boxPreviews[index]);
  const bulkRoom = MAX_BOXES - boxes.filter(isBoxUsed).length;
  const canAddBulk = Number.isInteger(Number(bulkCount)) && Number(bulkCount) > 0 && Number(bulkCount) <= bulkRoom && Number(bulkWeight) > 0;
  const addEqualBoxes = () => {
    const added = Number(bulkCount);
    const kept = boxes.map(isBoxUsed);
    const keep = <T,>(list: T[]) => list.filter((_, index) => kept[index]);
    setBoxes([...keep(boxes), ...Array.from({ length: added }, () => likeLastBox(bulkWeight))]);
    setBoxPhotos([...keep(boxPhotos), ...Array<null>(added).fill(null)]);
    setBoxPreviews([...keep(boxPreviews), ...Array<null>(added).fill(null)]);
    fileRefs.forEach(ref => { if (ref.current) ref.current.value = ""; });
    setBulkCount(""); setBulkWeight(""); setShowBulk(false);
  };

  const removeBox = (index: number) => {
    setBoxes(prev => prev.filter((_, i) => i !== index));
    setBoxPhotos(prev => prev.filter((_, i) => i !== index));
    setBoxPreviews(prev => prev.filter((_, i) => i !== index));
    fileRefs.forEach(ref => { if (ref.current) ref.current.value = ""; });
  };

  const handleBoxPhoto = (i: number, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBoxPhotos(prev => prev.map((p, idx) => idx === i ? file : p));
    const reader = new FileReader();
    reader.onload = ev => setBoxPreviews(prev => prev.map((p, idx) => idx === i ? (ev.target?.result as string) : p));
    reader.readAsDataURL(file);
  };

  const clearBoxPhoto = (i: number) => {
    setBoxPhotos(prev => prev.map((p, idx) => idx === i ? null : p));
    setBoxPreviews(prev => prev.map((p, idx) => idx === i ? null : p));
    if (fileRefs[i]?.current) fileRefs[i]!.current!.value = "";
  };

  // Each entered box weight is gross weight. The saved physical balance must
  // use net product weight after subtracting that box's tare.
  const totalPhysical = useMemo(() => Number(boxes.reduce((sum, box) => {
    return sum + (Number(calcNetWeight(box.weight, boxTare(box))) || 0);
  }, 0).toFixed(3)), [boxes]);
  const hasInvalidTare = boxes.some(box => {
    return Number(box.weight) > 0 && Number(boxTare(box) || "0") > Number(box.weight);
  });
  const measuredBoxCount = boxes.filter(box => Number(box.weight) > 0).length;
  const hasMeasuredBoxes = measuredBoxCount > 0;
  const isZeroCount = !editRecordId && confirmZero && !hasMeasuredBoxes;
  const unweighedBoxes = boxes.flatMap((box, i) => !(Number(box.weight) > 0) && (box.lot.trim() || boxPreviews[i]) ? [i + 1] : []);
  const displayedPhysicalCount = hasMeasuredBoxes ? totalPhysical
    : isZeroCount ? 0
    : editRecordId && manualPhysicalCount.trim() ? Number(manualPhysicalCount) : null;

  // Lo ya contado de este producto en el ciclo (solo al registrar uno nuevo).
  const { data: productCount } = useQuery<ProductCount>({
    queryKey: ["/api/inventory/product-count", form.productId, form.recordDate],
    queryFn: () => apiJson(`/api/inventory/product-count?productId=${form.productId}&date=${form.recordDate}`),
    enabled: showForm && !editRecordId && Boolean(form.productId),
    staleTime: 0,
  });
  const hasPreviousParts = !editRecordId && (productCount?.parts.length ?? 0) > 0;
  const effectiveMode: CountMode = countMode ?? (productCount?.needsRecount ? "replace" : "add");
  const alreadyCounted = hasPreviousParts && effectiveMode === "add" ? productCount!.total : 0;
  const productTotal = displayedPhysicalCount === null ? null : Number((alreadyCounted + displayedPhysicalCount).toFixed(3));
  const difference = productTotal !== null && form.previousBalance !== ""
    ? Number((productTotal - (parseFloat(form.previousBalance) || 0)).toFixed(3))
    : null;

  const resetForm = () => {
    setEditRecordId(null);
    setManualPhysicalCount("");
    setForm(emptyForm());
    setRequestId(newRequestId());
    setConfirmZero(false);
    setCountMode(null);
    setMutationError(null);
    setShowMore(false);
    setShowBulk(false);
    setBulkCount(""); setBulkWeight("");
    setShowScanner(false);
    clearDraft();
    setBoxes(emptyBoxes());
    setBoxPhotos(Array(NUM_BOXES).fill(null));
    setBoxPreviews(Array(NUM_BOXES).fill(null));
    fileRefs.forEach(r => { if (r.current) r.current.value = ""; });
  };

  const closeForm = () => { setConfirmDiscard(false); setShowForm(false); setLastSaved(null); resetForm(); };
  /** Cerrar con pesos sin guardar pide confirmación. */
  const requestClose = () => { if (!editRecordId && hasMeasuredBoxes) setConfirmDiscard(true); else closeForm(); };

  // Queries
  const { data: products = EMPTY_PRODUCTS } = useQuery<Product[]>({
    queryKey: ["/api/products", selectedWarehouse],
    queryFn: () => fetchAllPages<Product>(`/api/products?warehouse=${selectedWarehouse}`),
  });

  const { data: inventoryLocations = [], isLoading: locationsLoading, isError: locationsError } = useQuery<InventoryLocation[]>({
    queryKey: ["/api/locations", selectedWarehouse],
    queryFn: async () => {
      return (await fetchAllPages<InventoryLocation>(`/api/locations?warehouse=${selectedWarehouse}`))
        .filter(location => location.isActive && (
          selectedWarehouse !== "Q1" || location.type === "shelf" || location.type === "position"
        ));
    },
  });
  const locationOptions = useMemo(() => inventoryLocations.map(location => ({
    id: location.id, label: inventoryLocationLabel(location), parentLocationId: location.parentLocationId,
    zone: location.zone, rack: location.rack, shelf: location.shelf, position: location.position,
  })), [inventoryLocations]);

  // Avance del ciclo: ubicaciones y productos ya contados, también por otros usuarios.
  const { data: countContext } = useQuery<CountContext>({
    queryKey: ["/api/inventory/count-context", selectedWarehouse],
    queryFn: () => apiJson(`/api/inventory/count-context?warehouse=${selectedWarehouse}`),
    enabled: showForm,
    staleTime: 0,
    refetchInterval: showForm ? 30_000 : false,
  });

  // Open the selected product directly when arriving from the Q1 inventory board.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has("nuevo")) { // botón "Registrar conteo" del tablero
      setSelectedWarehouse("Q1");
      setShowForm(true);
      window.history.replaceState({}, "", window.location.pathname);
      return;
    }
    const requestedProductId = params.get("productId");
    if (!requestedProductId || !products.some(product => product.id === requestedProductId)) return;
    setSelectedWarehouse("Q1");
    selectProduct(requestedProductId);
    setShowForm(true);
    params.delete("productId");
    const nextQuery = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}`);
  }, [products]);

  const { data: records = [], isLoading, isError } = useQuery<InventoryRecord[]>({
    queryKey: ["/api/inventory", selectedWarehouse],
    queryFn: () => fetchAllPages<InventoryRecord>(`/api/inventory?warehouse=${selectedWarehouse}`),
  });

  const { data: stats, isLoading: statsLoading } = useQuery<InventoryStats>({
    queryKey: ["/api/inventory/stats", selectedWarehouse],
    queryFn: () => apiJson(`/api/inventory/stats?warehouse=${selectedWarehouse}`),
  });

  // Fetch active round for filtering
  const { data: activeRoundData } = useQuery<{ id: string; roundNumber: number } | null>({
    queryKey: ["/api/rounds/active", selectedWarehouse],
    queryFn: () => apiJson(`/api/rounds/active?warehouse=${selectedWarehouse}`).catch(() => null),
    refetchOnMount: true,
  });
  const activeRound = activeRoundData ?? null;

  const { data: latestBalances = EMPTY_BALANCES } = useQuery<BalanceRecord[]>({
    queryKey: ["/api/balances/latest", selectedWarehouse],
    queryFn: () => apiJson(`/api/balances/latest?warehouse=${selectedWarehouse}`),
  });

  // The API returns a row for each physical location. Sum those rows by
  // warehouse and product so inventory compares the complete warehouse stock.
  const balanceByCode = useMemo(() => {
    const result: Record<string, BalanceRecord> = {};
    for (const row of latestBalances) {
      const key = `${row.warehouse}::${row.type ?? ""}::${row.code}`;
      const current = result[key];
      result[key] = {
        ...row,
        quantity: String((Number(current?.quantity) || 0) + (Number(row.quantity) || 0)),
        ultimoConsumo: [current?.ultimoConsumo, row.ultimoConsumo].filter(Boolean).sort().at(-1) ?? null,
      };
    }
    return result;
  }, [latestBalances]);

  // Auto-fill previous balance when product changes
  useEffect(() => {
    if (editRecordId) return;
    if (!form.productId) {
      if (form.previousBalance !== "") setField("previousBalance", "");
      return;
    }
    const product = products.find(p => p.id === form.productId);
    if (!product) return;
    const balance = balanceByCode[`${product.warehouse}::${product.type ?? ""}::${product.code}`];
    const next = balance ? String(balance.quantity) : "";
    if (next !== form.previousBalance) setField("previousBalance", next);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.productId, products, balanceByCode, editRecordId]);

  const productMap = useMemo(() => Object.fromEntries(products.map(p => [p.id, p])), [products]);
  const productUnit = productMap[form.productId]?.unit ?? "";
  const isColorant = isColorantCode(productMap[form.productId]?.code ?? "");
  const filtered = useMemo(() => {
    let list = filterProduct === "all" ? records : records.filter(r => r.productId === filterProduct);
    if (showCurrentRoundOnly) {
      if (activeRound) {
        list = list.filter(r => r.roundId === activeRound.id);
      } else {
        // Sin ronda activa: mostrar solo registros de hoy
        list = list.filter(r => r.recordDate === today());
      }
    }
    if (debouncedSearch.trim()) {
      const q = debouncedSearch.toLowerCase().trim();
      list = list.filter(r => {
        const p = productMap[r.productId];
        if (!p) return false;
        return p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q);
      });
    }
    return list;
  }, [records, filterProduct, debouncedSearch, productMap, showCurrentRoundOnly, activeRound]);

  // La diferencia es la del producto completo, no la de una sola parte.
  const getDiff = (r: InventoryRecord) => r.countGroup?.difference ?? null;

  // ── Borrador: sobrevive a un refresco accidental ──────────────────────────
  // Solo para registros nuevos. Las fotos no se pueden guardar en el borrador.
  useEffect(() => {
    if (!showForm || editRecordId || !form.productId) return;
    const draft: CountDraft = { warehouse: selectedWarehouse, requestId, form, boxes, confirmZero, countMode };
    try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* sin espacio: se sigue sin borrador */ }
  }, [showForm, editRecordId, selectedWarehouse, requestId, form, boxes, confirmZero, countMode]);

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(DRAFT_KEY);
      if (!saved || new URLSearchParams(window.location.search).has("productId")) return;
      const draft = JSON.parse(saved) as CountDraft;
      if (!draft.form?.productId || !Array.isArray(draft.boxes)) return;
      setSelectedWarehouse(draft.warehouse);
      setRequestId(draft.requestId);
      setForm(draft.form);
      setBoxes(draft.boxes);
      setBoxPhotos(Array(draft.boxes.length).fill(null));
      setBoxPreviews(Array(draft.boxes.length).fill(null));
      setConfirmZero(draft.confirmZero);
      setCountMode(draft.countMode);
      setShowForm(true);
      toast({ title: "Recuperamos tu conteo sin guardar", description: "Revisa los pesos. Si habías tomado fotos, tómalas de nuevo." });
    } catch { /* borrador ilegible: se ignora */ }
  // Solo al abrir la página
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mutation
  const [mutationError, setMutationError] = useState<string | null>(null);
  const createMutation = useMutation({
    // El parámetro indica si se sigue contando en la misma ubicación.
    mutationFn: (_countAnother: boolean) => {
      setMutationError(null);
      const fd = new FormData();
      fd.append("productId", form.productId);
      fd.append("warehouse", selectedWarehouse);
      fd.append("recordDate", form.recordDate);
      fd.append("previousBalance", form.previousBalance || "0");
      fd.append("clientRequestId", requestId);
      fd.append("confirmZero", String(isZeroCount));
      if (hasPreviousParts) fd.append("countMode", effectiveMode);
      fd.append("location", form.location);
      fd.append("locationId", form.locationId);
      fd.append("responsible", form.responsible || "");
      fd.append("missingLabel", String(form.missingLabel)); fd.append("notes", form.notes);
      fd.append("boxesData", JSON.stringify(boxes.map(box => ({ weight: box.weight, tare: boxTare(box), lot: box.lot.trim() }))));
      // Attach photos
      boxPhotos.forEach((photo, i) => {
        if (photo && i < fileRefs.length) fd.append(`photo${i}`, photo);
      });
      return apiForm("/api/inventory", fd, "POST");
    },
    // Reintentar es seguro: el servidor reconoce requestId y no duplica.
    retry: retryNetworkOnly,
    onSuccess: (saved: { photoWarnings?: number; physicalCount: number }, countAnother) => {
      refreshCounts();
      warnLostPhotos(saved);
      if (!countAnother) {
        toast({ title: "Inventario guardado", description: "El registro de inventario fue guardado correctamente." });
        closeForm();
        return;
      }
      setLastSaved({ name: productMap[form.productId]?.name ?? "", unit: productUnit, count: Number(saved.physicalCount) });
      const { recordDate, location, locationId } = form;
      resetForm();
      setForm({ ...emptyForm(), recordDate, location, locationId });
      focusField("count-product");
    },
    onError: (e: Error) => {
      const message = e instanceof TypeError ? "No hay conexión con el servidor. Tu conteo sigue aquí: vuelve a presionar Guardar cuando tengas señal." : e.message;
      setMutationError(message);
      toast({ title: "Error al guardar", description: message, variant: "destructive", duration: 8000 });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiJson(`/api/inventory/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refreshCounts();
      toast({ title: "Registro eliminado" });
      setDeleteTarget(null);
    },
    onError: (e: Error) => { toast({ title: "Error", description: e.message, variant: "destructive" }); setDeleteTarget(null); },
  });

  const editMutation = useMutation({
    mutationFn: () => {
      if (!editRecordId) throw new Error("Selecciona un conteo para editar.");
      const fd = new FormData();
      fd.append("productId", form.productId);
      fd.append("warehouse", selectedWarehouse);
      fd.append("recordDate", form.recordDate);
      fd.append("previousBalance", form.previousBalance || "0");
      fd.append("location", form.location);
      fd.append("locationId", form.locationId);
      fd.append("responsible", form.responsible || "");
      fd.append("missingLabel", String(form.missingLabel));
      fd.append("notes", form.notes);
      const hasMeasuredBoxes = boxes.some(box => Number(box.weight) > 0);
      const physicalValue = hasMeasuredBoxes ? String(totalPhysical) : manualPhysicalCount;
      fd.append("physicalCount", physicalValue);
      const boxesData = boxes.map((box, index) => ({
        weight: box.weight,
        tare: boxTare(box),
        lot: box.lot.trim(),
        removePhoto: !boxPreviews[index],
        sourceBoxNumber: box.sourceBoxNumber,
      }));
      fd.append("boxesData", JSON.stringify(boxesData));
      boxPhotos.forEach((photo, index) => { if (photo && index < 5) fd.append(`photo${index}`, photo); });
      return apiForm(`/api/inventory/${editRecordId}`, fd, "PUT");
    },
    retry: retryNetworkOnly,
    onSuccess: (saved: { photoWarnings?: number }) => {
      refreshCounts();
      warnLostPhotos(saved);
      toast({ title: "Conteo actualizado", description: "Se guardaron los cambios del registro." });
      setShowForm(false);
      resetForm();
    },
    onError: (e: Error) => toast({ title: "No se pudo actualizar", description: e.message, variant: "destructive", duration: 8000 }),
  });

  const openEditRecord = (record: InventoryRecord) => {
    setEditRecordId(record.id);
    // La API envía números; el formulario trabaja con texto.
    setManualPhysicalCount(record.physicalCount == null ? "" : String(record.physicalCount));
    setForm({
      productId: record.productId,
      recordDate: record.recordDate,
      previousBalance: String(record.previousBalance ?? ""),
      location: record.location ?? "",
      locationId: record.locationId ?? "",
      responsible: record.responsible ?? "",
      missingLabel: Boolean(record.missingLabel),
      notes: record.notes ?? "",
    });
    const existingBoxes = record.boxes ?? [];
    const boxCount = Math.max(NUM_BOXES, existingBoxes.length);
    setBoxes(Array.from({ length: boxCount }, (_, index) => {
      const box = existingBoxes[index];
      return {
        weight: box?.weight ?? "",
        tare: box?.tare && !TARE_PRESETS.some(preset => preset.value === box.tare) ? "otro" : box?.tare ?? "0",
        customTare: box?.tare && !TARE_PRESETS.some(preset => preset.value === box.tare) ? box.tare : "",
        netWeight: "0.000",
        lot: box?.lot ?? "",
        sourceBoxNumber: box?.boxNumber,
      };
    }));
    setBoxPhotos(Array(boxCount).fill(null));
    setBoxPreviews(Array.from({ length: boxCount }, (_, index) => existingBoxes[index]?.photoUrl ?? null));
    fileRefs.forEach(ref => { if (ref.current) ref.current.value = ""; });
    setMutationError(null);
    setLastSaved(null);
    setShowForm(true);
  };

  const canSubmit = !hasInvalidTare && Boolean(form.productId) && (hasMeasuredBoxes || isZeroCount);
  const canEditSubmit = !hasInvalidTare && Boolean(form.productId) && (hasMeasuredBoxes || manualPhysicalCount.trim() !== "");
  const canEditRecord = (r: InventoryRecord) => Boolean(canWrite) && !r.supersededAt;

  return (
    <AppLayout>
      <div className="space-y-6">

        {/* Header */}
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-xl bg-emerald-100 flex items-center justify-center">
              <ClipboardList className="w-6 h-6 text-emerald-600" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-slate-900">Toma de Inventario</h1>
              <p className="text-slate-500 text-sm">Registro de existencias por producto y lote</p>
            </div>
          </div>
          <div className="flex items-center gap-3 flex-wrap sm:flex-nowrap">
            <Select value={selectedWarehouse} onValueChange={v => { setSelectedWarehouse(v); setFilterProduct("all"); }}>
              <SelectTrigger className="w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WAREHOUSES.map(w => <SelectItem key={w} value={w}>{w}</SelectItem>)}
              </SelectContent>
            </Select>
            {canWrite && (
              <>
                <div className="hidden sm:flex items-center gap-2">
                  <Button variant="outline" size="sm" className="gap-1.5 text-slate-600" onClick={handleTemplate}>
                    <Download className="w-3.5 h-3.5" /> Plantilla
                  </Button>
                  <label className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 bg-white text-sm font-medium text-slate-600 cursor-pointer hover:bg-slate-50 transition-colors ${importing ? "opacity-50 pointer-events-none" : ""}`}>
                    {importing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                    Importar Excel
                    <input ref={importFileRef} type="file" accept=".xlsx,.xls" className="sr-only" onChange={handleImportFile} disabled={importing} />
                  </label>
                </div>
                <Button onClick={() => setShowForm(true)} className="gap-2 bg-emerald-600 hover:bg-emerald-700 w-full sm:w-auto px-6 py-2.5 sm:py-1.5 text-sm sm:text-sm">
                  <Plus className="w-5 h-5 sm:w-4 sm:h-4" /> Nuevo Registro
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Stats por almacén */}
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2 ml-1">
            Estado del almacén {selectedWarehouse}
          </p>
          <CoverageStats stats={stats} isLoading={statsLoading} warehouse={selectedWarehouse} />
        </div>

        {/* Resumen de registros */}
        <div>
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-2 ml-1">
            Registros del almacén {selectedWarehouse}
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: "Total Registros", val: records.length, color: "text-slate-900" },
              { label: "Con Diferencia", val: records.filter(r => { const d = getDiff(r); return d !== null && Math.abs(d) >= 0.01; }).length, color: "text-amber-600" },
              { label: "Sin Diferencia", val: records.filter(r => { const d = getDiff(r); return d !== null && Math.abs(d) < 0.01; }).length, color: "text-emerald-600" },
              { label: "Con Cajas", val: records.filter(r => (r.boxes?.length ?? 0) > 0).length, color: "text-violet-600" },
            ].map(s => (
              <div key={s.label} className="bg-white rounded-xl border border-slate-100 p-3 sm:p-4">
                <p className="text-xs text-slate-500 mb-1">{s.label}</p>
                <p className={`text-2xl font-bold ${s.color}`}>{s.val}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Filtro por producto */}
        <div className="bg-white rounded-xl border border-slate-100 p-4">
          <Select value={filterProduct} onValueChange={setFilterProduct}>
            <SelectTrigger className="w-full sm:w-72">
              <SelectValue placeholder="Filtrar por producto" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos los productos</SelectItem>
              {products.map(p => <SelectItem key={p.id} value={p.id}>{p.code} — {p.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>

              <div className="flex flex-wrap items-center gap-3 mt-2 sm:mt-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setShowCurrentRoundOnly(false);
                    setFilterProduct("all");
                    setSearchTerm("");
                    setDebouncedSearch("");
                  }}
                >
                  Ver historial completo
                </Button>
                <label className="flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={showCurrentRoundOnly}
                    onChange={e => setShowCurrentRoundOnly(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span className="text-xs text-slate-600 font-medium">
                    {activeRound ? `Solo ronda actual #${activeRound.roundNumber}` : "Solo inventario de hoy"}
                  </span>
                </label>
              </div>

        {/* Buscador inteligente */}
        <div className="bg-white rounded-xl border border-slate-100 p-4">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
            <Input
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              placeholder="Buscar producto por código o nombre…"
              className="pl-9"
            />
            {searchTerm && (
              <button
                onClick={() => { setSearchTerm(""); setDebouncedSearch(""); }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          {debouncedSearch && (
            <p className="text-xs text-slate-400 mt-2">
              {filtered.length} resultado{filtered.length !== 1 ? "s" : ""} para "{debouncedSearch}"
            </p>
          )}
        </div>

        {/* Tabla */}
        <div className="bg-white rounded-xl border border-slate-100 overflow-hidden">
          {canWrite && <p className="flex items-center gap-1.5 border-b border-slate-100 bg-emerald-50/60 px-4 py-2 text-xs text-emerald-800"><Pencil className="h-3.5 w-3.5" />Haz clic en cualquier fila para editar los datos del conteo.</p>}
          {isLoading ? (
            <div className="flex items-center justify-center py-16 gap-3 text-slate-500">
              <Loader2 className="w-5 h-5 animate-spin" /> Cargando registros...
            </div>
          ) : isError ? (
            <div className="flex flex-col items-center justify-center py-16 gap-3 text-slate-500">
              <AlertCircle className="w-8 h-8 text-red-400" />
              <p className="text-sm">No se pudo cargar el inventario</p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 gap-3 text-slate-400">
              <ClipboardList className="w-10 h-10" />
              <p className="text-sm font-medium">No hay registros de inventario en {selectedWarehouse}</p>
              {canWrite && (
                <Button variant="outline" size="sm" onClick={() => setShowForm(true)} className="gap-2 mt-1">
                  <Plus className="w-4 h-4" /> Crear primer registro
                </Button>
              )}
            </div>
          ) : (
            <div className="min-w-0">
              <Table className="min-w-[1280px] table-fixed">
                <colgroup>
                  <col className="w-[95px]" />
                  <col className="w-[215px]" />
                  <col className="w-[95px]" />
                  <col className="w-[95px]" />
                  <col className="w-[100px]" />
                  <col className="w-[60px]" />
                  <col className="w-[180px]" />
                  <col className="w-[105px]" />
                  <col className="w-[110px]" />
                  <col className="w-[180px]" />
                  {canDelete && <col className="w-11" />}
                </colgroup>
                <TableHeader>
                  <TableRow className="bg-slate-50">
                    <TableHead className="font-semibold text-slate-600">Fecha</TableHead>
                    <TableHead className="font-semibold text-slate-600">Producto</TableHead>
                    <TableHead className="font-semibold text-slate-600 text-right">Saldo Sistema</TableHead>
                    <TableHead className="font-semibold text-slate-600 text-right">Total Físico</TableHead>
                    <TableHead className="font-semibold text-slate-600 text-center">Diferencia</TableHead>
                    <TableHead className="font-semibold text-slate-600 text-center">Cajas</TableHead>
                    <TableHead className="font-semibold text-slate-600">Ubicación</TableHead>
                    <TableHead className="font-semibold text-slate-600 whitespace-nowrap">Últ. Consumo</TableHead>
                    <TableHead className="font-semibold text-slate-600 whitespace-nowrap">Sin movimiento</TableHead>
                    <TableHead className="font-semibold text-slate-600">Observaciones</TableHead>
                    {canDelete && <TableHead className="w-12" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map(r => {
                    const d = getDiff(r);
                    const product = productMap[r.productId];
                    const parts = r.countGroup?.parts ?? 0;
                    const editable = canEditRecord(r);
                    const boxCount = (r.boxes ?? []).filter(b => b.weight || b.lot || b.photoUrl).length;
                    return (
                      <TableRow
                        key={r.id}
                        onClick={() => editable && openEditRecord(r)}
                        onKeyDown={event => { if (editable && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); openEditRecord(r); } }}
                        tabIndex={editable ? 0 : undefined}
                        aria-label={editable ? `Editar conteo de ${product?.name ?? r.productId} del ${r.recordDate}` : undefined}
                        className={`${r.supersededAt ? "opacity-60" : ""} ${editable ? "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-600" : ""} hover:bg-slate-50/70`}
                      >
                        <TableCell className="text-sm text-slate-700 font-medium whitespace-nowrap">{r.recordDate}</TableCell>
                        <TableCell className="overflow-hidden">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-slate-900" title={product?.name ?? r.productId}>{product?.name ?? r.productId}</p>
                            <p className="text-xs text-slate-400">{product?.code} · {product?.unit}</p>
                            {r.supersededAt && <span className="text-[11px] font-medium text-slate-500">Reemplazado por un reconteo</span>}
                            {parts > 1 && <span className="text-[11px] font-medium text-violet-700">1 de {parts} partes · total {r.countGroup!.total.toFixed(2)}</span>}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right font-mono text-sm text-slate-500">
                          {Number(r.previousBalance).toFixed(2)}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right font-mono text-sm font-bold text-slate-900">
                          {r.physicalCount != null
                            ? Number(r.physicalCount).toFixed(2)
                            : <span className="text-slate-300">—</span>}
                        </TableCell>
                        <TableCell className="text-center">
                          {d === null ? (
                            <span className="text-slate-300 text-xs">—</span>
                          ) : Math.abs(d) < 0.01 ? (
                            <span className="flex items-center justify-center gap-1 text-emerald-600 text-xs font-semibold bg-emerald-50 rounded-full px-2 py-0.5">
                              <Minus className="w-3 h-3" /> Exacto
                            </span>
                          ) : d > 0 ? (
                            <span className="flex items-center justify-center gap-1 text-blue-600 text-xs font-semibold bg-blue-50 rounded-full px-2 py-0.5">
                              <TrendingUp className="w-3 h-3" />+{d.toFixed(2)}
                            </span>
                          ) : (
                            <span className="flex items-center justify-center gap-1 text-red-500 text-xs font-semibold bg-red-50 rounded-full px-2 py-0.5">
                              <TrendingDown className="w-3 h-3" />{d.toFixed(2)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-center">
                          {boxCount > 0 ? (
                            <button
                              onClick={event => { event.stopPropagation(); setViewBoxesRecord(r); }}
                              className="inline-flex items-center gap-1 text-emerald-600 hover:text-emerald-800 text-xs font-medium bg-emerald-50 hover:bg-emerald-100 rounded-full px-2 py-0.5 transition-colors">
                              <Box className="w-3 h-3" /> {boxCount}
                            </button>
                          ) : (
                            <span className="text-slate-300 text-xs">—</span>
                          )}
                        </TableCell>
                        <TableCell className="overflow-hidden text-sm">
                          {r.location
                            ? <span title={r.location} className="flex min-w-0 max-w-full items-center gap-1 rounded-full bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700">
                                <MapPin className="h-3 w-3 flex-shrink-0 text-slate-400" />
                                <span className="min-w-0 truncate">{r.location}</span>
                              </span>
                            : <span className="text-slate-300 text-xs">—</span>
                          }
                        </TableCell>
                        <TableCell className="overflow-hidden text-sm whitespace-nowrap">
                          {(() => {
                            const uc = product ? balanceByCode[`${product.warehouse}::${product.type ?? ""}::${product.code}`]?.ultimoConsumo : null;
                            return uc
                              ? <span className="font-medium text-slate-700">{uc}</span>
                              : <span className="text-slate-300">—</span>;
                          })()}
                        </TableCell>
                        <TableCell className="text-center whitespace-nowrap">
                          {(() => {
                            const uc = product ? balanceByCode[`${product.warehouse}::${product.type ?? ""}::${product.code}`]?.ultimoConsumo : null;
                            const sm = sinMovimiento(uc);
                            return <span className={`text-xs font-semibold ${sm.color}`}>{sm.label}</span>;
                          })()}
                        </TableCell>
                        <TableCell className="max-w-[190px] overflow-hidden text-ellipsis whitespace-nowrap text-sm text-slate-500" title={r.notes ?? undefined}>
                          {r.notes || <span className="text-slate-300">—</span>}
                        </TableCell>
                        {canDelete && (
                          <TableCell className="text-right">
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-slate-400 hover:text-red-600 hover:bg-red-50"
                              aria-label="Eliminar registro"
                              onClick={event => { event.stopPropagation(); setDeleteTarget(r); }}>
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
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

        {/* ── Formulario de registro / edición ── */}
        <Dialog open={showForm} onOpenChange={open => { if (!open) requestClose(); }}>
          <DialogContent
            className="grid-rows-[auto_1fr_auto] gap-0 overflow-y-auto p-0 max-sm:h-[100dvh] max-sm:!rounded-none sm:max-h-[92vh] sm:max-w-2xl"
            onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement | null)?.focus(); }}
            // Un toque fuera de la ventana no debe borrar un conteo a medias.
            onInteractOutside={event => event.preventDefault()}
            onEscapeKeyDown={event => { if (document.querySelector("[data-picker-open]")) event.preventDefault(); }}
          >
            <DialogHeader className="space-y-1 border-b border-slate-100 px-4 py-3 pr-12 text-left sm:px-6">
              <DialogTitle className="flex items-center gap-2 text-base sm:text-lg">
                <ClipboardList className="h-5 w-5 shrink-0 text-emerald-600" /> {editRecordId ? "Editar Registro de Conteo" : "Nuevo Registro de Inventario"}
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-normal text-slate-500">{selectedWarehouse}</span>
              </DialogTitle>
              {!editRecordId && countContext && (
                <p className="text-xs text-slate-500">
                  {countContext.cycle
                    ? `${countContext.cycle.name}: ${countContext.cycle.countedProducts} de ${countContext.cycle.totalProducts} productos contados`
                    : "Sin ciclo activo: el conteo se guarda por fecha."}
                </p>
              )}
            </DialogHeader>

            <div className="space-y-4 px-4 py-4 sm:px-6">
              {lastSaved && (
                <p role="status" className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                  <span>Guardado: <strong>{lastSaved.name}</strong>, <span className="font-mono">{lastSaved.count.toFixed(3)} {lastSaved.unit}</span></span>
                </p>
              )}

              {/* 1. Dónde */}
              <div className="space-y-1.5">
                <Label htmlFor="count-location" className="flex items-center gap-2">
                  <MapPin className="h-4 w-4 text-emerald-600" /> Ubicación
                </Label>
                <LocationPicker options={locationOptions} context={countContext} locationId={form.locationId} location={form.location}
                  editing={Boolean(editRecordId)} busy={Boolean(form.productId)}
                  onChange={value => {
                    setForm(current => ({ ...current, ...value }));
                    if (value.location && !form.productId) focusField("count-product");
                  }} />
                {locationsLoading && <p className="text-xs text-slate-500">Cargando ubicaciones…</p>}
                {locationsError && <p className="text-xs text-amber-700">No se pudo cargar el catálogo; puedes escribir la ubicación.</p>}
              </div>

              {/* 2. Qué */}
              <div className="space-y-1.5">
                <Label htmlFor="count-product">Producto <span className="text-red-500">*</span></Label>
                <div className="flex gap-2">
                  <div className="min-w-0 flex-1">
                    <ProductPicker products={products} value={form.productId} onChange={selectProduct} context={countContext} />
                  </div>
                  <Button type="button" variant={showScanner ? "default" : "outline"} className="h-11 w-11 shrink-0 p-0"
                    aria-label={showScanner ? "Ocultar escáner" : "Escanear código"} title="Escanear código" onClick={() => setShowScanner(v => !v)}>
                    <ScanLine className="h-5 w-5" />
                  </Button>
                </div>
              </div>
              {showScanner && (
                <BarcodeScanner
                  products={products}
                  onProductFound={(id) => { selectProduct(id); setShowScanner(false); }}
                  onClose={() => setShowScanner(false)}
                />
              )}

              {/* Saldo en sistema (auto-cargado) */}
              {form.productId && (() => {
                const product = productMap[form.productId];
                const balance = product ? balanceByCode[`${product.warehouse}::${product.type ?? ""}::${product.code}`] : undefined;
                const uc = balance?.ultimoConsumo ?? null;
                const sm = sinMovimiento(uc);
                const oldBalance = !editRecordId && productCount?.balanceDate && productCount.balanceDate < today();
                return (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="text-xs text-slate-500">
                        <p className="font-semibold text-slate-600">
                          Saldo en sistema{!editRecordId && productCount?.balanceDate ? ` al ${productCount.balanceDate}` : ""}
                        </p>
                        <p>{uc ? `Último consumo: ${uc}` : "Sin consumo registrado"}{sm.label !== "—" && ` · ${sm.label} sin movimiento`}</p>
                      </div>
                      {editRecordId && canDelete
                        ? <Input type="number" step="0.001" value={form.previousBalance} onChange={e => setField("previousBalance", e.target.value)} className="w-36 text-right font-mono text-lg font-bold" aria-label="Saldo sistema usado" />
                        : <span className="shrink-0 font-mono text-xl font-bold text-slate-800">
                          {form.previousBalance ? parseFloat(form.previousBalance).toFixed(2) : <span className="text-slate-300">—</span>}
                          <span className="ml-1 text-xs font-normal text-slate-500">{product?.unit}</span>
                        </span>}
                    </div>
                    {!form.previousBalance && <p className="mt-1 text-xs text-slate-500">Sin saldo registrado: se comparará contra 0.</p>}
                    {oldBalance && <p className="mt-1 text-xs font-medium text-amber-700">Este saldo no es de hoy. Actualiza NOW antes de contar para que la diferencia sea real.</p>}
                  </div>
                );
              })()}

              {/* Lo ya contado en este ciclo: sumar o recontar */}
              {hasPreviousParts && productCount && (
                <ConteoPrevio data={productCount} unit={productUnit} mode={effectiveMode} onModeChange={setCountMode} />
              )}

              {editRecordId && !hasMeasuredBoxes && <div className="space-y-1.5">
                <Label htmlFor="manual-physical-count">Conteo físico manual</Label>
                <Input id="manual-physical-count" type="number" min="0" step="0.001" value={manualPhysicalCount} onChange={e => setManualPhysicalCount(e.target.value)} placeholder="Peso o cantidad física" />
              </div>}

              {/* 3. Cuánto */}
              <section aria-labelledby="boxes-title">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h3 id="boxes-title" className="flex items-center gap-2 text-sm font-medium">
                    <Box className="h-4 w-4 text-emerald-600" /> Cajas y lotes
                  </h3>
                  {isColorant && !boxes.every(box => boxTare(box) === String(COLORANT_TARE)) && (
                    <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => setBoxes(prev => prev.map(b => ({ ...b, tare: String(COLORANT_TARE), customTare: "" })))}>
                      Colorante: aplicar tara de {COLORANT_TARE} kg
                    </Button>
                  )}
                </div>
                <div className="overflow-hidden rounded-xl border border-slate-200">
                  {boxes.map((box, i) => {
                    const tare = Number(boxTare(box) || "0");
                    const tooHeavy = Number(box.weight) > 0 && tare > Number(box.weight);
                    return (
                      <div key={i} className="border-b border-slate-100 px-3 py-2.5 last:border-0">
                        <div className="flex items-center gap-2">
                          <span className="w-5 shrink-0 text-center text-xs font-bold text-slate-400">{i + 1}</span>
                          <Input
                            id={`box-weight-${i}`}
                            type="number" inputMode="decimal" enterKeyHint="next" step="0.001" min="0"
                            placeholder="0.00"
                            aria-label={`Peso de la caja ${i + 1}`}
                            value={box.weight}
                            onChange={e => updateBox(i, "weight", e.target.value)}
                            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); goToNextBox(i); } }}
                            className="h-11 min-w-0 flex-1 font-mono text-base"
                          />
                          <select
                            aria-label={`Tara de la caja ${i + 1}`}
                            value={box.tare || "0"}
                            onChange={e => updateBox(i, "tare", e.target.value)}
                            className={`h-11 w-28 shrink-0 rounded-md border px-2 text-sm ${tare > 0 || box.tare === "otro" ? "border-amber-400 bg-amber-50 font-medium text-amber-900" : "border-input bg-background text-slate-600"}`}
                          >
                            {TARE_PRESETS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                          </select>
                          {i < fileRefs.length && <input
                            ref={fileRefs[i]}
                            type="file"
                            accept="image/*"
                            capture="environment"
                            className="hidden"
                            onChange={e => handleBoxPhoto(i, e)}
                          />}
                          {i < fileRefs.length && !boxPreviews[i] && (
                            <button type="button" aria-label={`Tomar foto de la caja ${i + 1}`} onClick={() => fileRefs[i]?.current?.click()}
                              className="flex h-11 w-10 shrink-0 items-center justify-center rounded-md border border-dashed border-slate-300 text-slate-400 hover:border-emerald-400 hover:text-emerald-600">
                              <Camera className="h-4 w-4" />
                            </button>
                          )}
                          {boxPreviews[i] && (
                            <button type="button" aria-label={`Ver foto de la caja ${i + 1}`} onClick={() => setViewPhoto(boxPreviews[i]!)}
                              className="h-11 w-10 shrink-0 overflow-hidden rounded-md border border-slate-200">
                              <img src={photoSrc(boxPreviews[i]!, 200)} alt="" className="h-full w-full object-cover" />
                            </button>
                          )}
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-7">
                          <Input type="text" placeholder="Lote (opcional)" aria-label={`Lote de la caja ${i + 1}`} value={box.lot} maxLength={120}
                            onChange={e => updateBox(i, "lot", e.target.value)} className="h-9 w-36 flex-1 text-sm sm:max-w-52" />
                          {box.tare === "otro" && <Input type="number" inputMode="decimal" step="0.1" min="0" placeholder="Tara (kg)" aria-label={`Tara manual de la caja ${i + 1}`} value={box.customTare ?? ""} onChange={e => updateBox(i, "customTare", e.target.value)} className="h-9 w-24 text-sm" />}
                          {Number(box.weight) > 0 && tare > 0 && !tooHeavy && <span className="text-xs font-medium text-emerald-700">Neto {calcNetWeight(box.weight, boxTare(box))}</span>}
                          {tooHeavy && <span className="text-xs font-medium text-red-600">La tara supera el peso bruto.</span>}
                          <span className="ml-auto flex">
                            {boxPreviews[i] && <button type="button" onClick={() => clearBoxPhoto(i)} className="px-2 py-1.5 text-xs text-slate-500 hover:text-red-600">Quitar foto</button>}
                            {boxes.length > 1 && <button type="button" aria-label={`Quitar caja ${i + 1}`} onClick={() => removeBox(i)} className="px-2 py-1.5 text-slate-400 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" className="h-11" disabled={boxes.length >= MAX_BOXES}
                    onClick={() => { flushSync(addBox); focusField(`box-weight-${boxes.length}`); }}>
                    <Plus className="mr-1 h-4 w-4" />Agregar caja
                  </Button>
                  <Button type="button" variant="outline" className="h-11" aria-expanded={showBulk} disabled={boxes.length >= MAX_BOXES}
                    onClick={() => { setShowBulk(v => !v); if (!showBulk) focusField("bulk-count"); }}>
                    <Copy className="mr-1.5 h-4 w-4" />Varias iguales
                  </Button>
                </div>
                {showBulk && (
                  <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3"
                    onKeyDown={e => { if (e.key === "Enter" && canAddBulk) { e.preventDefault(); addEqualBoxes(); } }}>
                    <div className="flex items-end gap-2">
                      <div className="flex-1 space-y-1">
                        <Label htmlFor="bulk-count" className="text-xs">Cantidad</Label>
                        <Input id="bulk-count" type="number" inputMode="numeric" min="1" max={bulkRoom} step="1" value={bulkCount} onChange={e => setBulkCount(e.target.value)} placeholder="20" className="h-11 bg-white font-mono" />
                      </div>
                      <span className="pb-3 text-slate-400">×</span>
                      <div className="flex-1 space-y-1">
                        <Label htmlFor="bulk-weight" className="text-xs">Peso de cada una</Label>
                        <Input id="bulk-weight" type="number" inputMode="decimal" min="0" step="0.001" value={bulkWeight} onChange={e => setBulkWeight(e.target.value)} placeholder="25" className="h-11 bg-white font-mono" />
                      </div>
                      <Button type="button" className="h-11" disabled={!canAddBulk} onClick={addEqualBoxes}>Agregar</Button>
                    </div>
                    <p className="mt-2 text-xs text-slate-500">
                      {Number(bulkCount) > bulkRoom ? <span className="font-medium text-red-600">Caben {bulkRoom} más: el máximo es {MAX_BOXES} cajas por registro.</span>
                        : Number(boxTare(boxes[boxes.length - 1]!) || "0") > 0 ? `Con tara de ${boxTare(boxes[boxes.length - 1]!)} kg cada una, como la última caja.`
                        : "Sin tara, como la última caja."}
                    </p>
                  </div>
                )}
                {unweighedBoxes.length > 0 && (
                  <p className="mt-2 text-xs font-medium text-amber-700">
                    {unweighedBoxes.length === 1 ? `La caja ${unweighedBoxes[0]} no tiene peso y no se sumará.` : `Las cajas ${unweighedBoxes.join(", ")} no tienen peso y no se sumarán.`}
                  </p>
                )}
              </section>

              <div className="flex flex-wrap gap-x-6 gap-y-1">
                {!editRecordId && !hasMeasuredBoxes && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-slate-700">
                    <input type="checkbox" checked={confirmZero} onChange={e => setConfirmZero(e.target.checked)} className="h-5 w-5 rounded border-slate-300" />
                    <span><strong>Sin stock</strong> (registrar 0)</span>
                  </label>
                )}
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-slate-700">
                  <input type="checkbox" checked={form.missingLabel} onChange={e => setField("missingLabel", e.target.checked)} className="h-5 w-5 rounded border-slate-300" />
                  Falta etiqueta al producto
                </label>
              </div>

              {/* Lo que casi nunca cambia */}
              {!editRecordId && (
                <button type="button" aria-expanded={showMore} onClick={() => setShowMore(v => !v)} className="flex min-h-11 w-full items-center justify-between gap-2 border-t border-slate-100 pt-2 text-left text-sm text-slate-600">
                  <span>
                    Fecha y observaciones
                    <span className={`block text-xs ${form.recordDate === today() ? "text-slate-400" : "font-medium text-amber-700"}`}>
                      {form.recordDate === today() ? "Hoy" : form.recordDate}{form.notes.trim() ? " · con observaciones" : ""}
                    </span>
                  </span>
                  <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${showMore ? "rotate-180" : ""}`} />
                </button>
              )}
              {(showMore || editRecordId) && (
                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="count-date">Fecha</Label>
                    <Input id="count-date" type="date" value={form.recordDate} onChange={e => setField("recordDate", e.target.value)} className="w-44" />
                  </div>
                  {editRecordId && <div className="space-y-1.5"><Label htmlFor="inventory-responsible">Responsable del conteo</Label><Input id="inventory-responsible" value={form.responsible} onChange={e => setField("responsible", e.target.value)} maxLength={120} placeholder="Nombre del responsable" /></div>}
                  <div className="space-y-1.5">
                    <Label htmlFor="count-notes">Observaciones generales</Label>
                    <Textarea id="count-notes" placeholder="Observaciones adicionales del conteo..." value={form.notes} onChange={e => setField("notes", e.target.value)} rows={2} className="resize-none" />
                  </div>
                </div>
              )}
            </div>

            {/* Total y guardar: siempre a la vista */}
            <div className="sticky bottom-0 z-10 space-y-2.5 border-t border-slate-200 bg-white px-4 py-3 sm:px-6">
              {mutationError && (
                <p role="alert" className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> {mutationError}
                </p>
              )}
              {displayedPhysicalCount !== null && (
                <div className="flex items-center justify-between gap-3">
                  <div className="text-xs text-slate-500">
                    <p className="font-mono text-lg font-bold leading-tight text-slate-900">{displayedPhysicalCount.toFixed(3)} {productUnit}</p>
                    <p>
                      {measuredBoxCount > 0 && `${measuredBoxCount} ${measuredBoxCount === 1 ? "caja" : "cajas"}`}
                      {alreadyCounted > 0 && ` · total del producto ${productTotal!.toFixed(3)}`}
                    </p>
                  </div>
                  {difference !== null && form.productId && (
                    <div className={`text-right ${Math.abs(difference) < 0.01 ? "text-emerald-700" : difference > 0 ? "text-blue-700" : "text-red-600"}`}>
                      <p className="font-mono text-lg font-bold leading-tight">{difference > 0 ? "+" : ""}{difference.toFixed(3)}</p>
                      <p className="text-xs">{Math.abs(difference) < 0.01 ? "Coincide con el sistema" : difference > 0 ? "Sobra según el sistema" : "Falta según el sistema"}</p>
                    </div>
                  )}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                <Button type="button" variant="ghost" className="h-11 max-sm:order-3 max-sm:h-9 max-sm:w-full" onClick={requestClose}>Cancelar</Button>
                {editRecordId ? (
                  <Button onClick={() => editMutation.mutate()} disabled={editMutation.isPending || !canEditSubmit} className="h-11 bg-emerald-600 hover:bg-emerald-700 max-sm:flex-1">
                    {editMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Guardar cambios
                  </Button>
                ) : (
                  <>
                    <Button variant="outline" onClick={() => createMutation.mutate(false)} disabled={createMutation.isPending || !canSubmit} className="h-11 max-sm:order-2 max-sm:px-3">
                      Guardar y cerrar
                    </Button>
                    <Button id="save-and-next" onClick={() => createMutation.mutate(true)} disabled={createMutation.isPending || !canSubmit} className="h-11 bg-emerald-600 hover:bg-emerald-700 max-sm:order-1 max-sm:flex-1 max-sm:px-3">
                      {createMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Guardar y contar otro
                    </Button>
                  </>
                )}
              </div>
            </div>
          </DialogContent>
        </Dialog>

        <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>¿Descartar este conteo?</AlertDialogTitle>
              <AlertDialogDescription>Ya ingresaste {totalPhysical.toFixed(3)} {productUnit} y todavía no se guarda.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Seguir contando</AlertDialogCancel>
              <AlertDialogAction className="bg-red-600 hover:bg-red-700" onClick={closeForm}>Descartar</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* ── Detalle de cajas ── */}
        <BoxesDialog
          record={viewBoxesRecord}
          productName={viewBoxesRecord ? (productMap[viewBoxesRecord.productId]?.name ?? "") : ""}
          unit={viewBoxesRecord ? (productMap[viewBoxesRecord.productId]?.unit ?? "") : ""}
          onClose={() => setViewBoxesRecord(null)}
          onViewPhoto={url => setViewPhoto(url)}
        />

        {/* ── Eliminar ── */}
        <AlertDialog open={!!deleteTarget} onOpenChange={o => { if (!o) setDeleteTarget(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>¿Eliminar registro?</AlertDialogTitle>
              <AlertDialogDescription>
                Se eliminará el registro del {deleteTarget?.recordDate}. Esta acción no se puede deshacer.
              </AlertDialogDescription>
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

        {/* ── Visor de foto ── */}
        {viewPhoto && <PhotoViewer url={viewPhoto} onClose={() => setViewPhoto(null)} />}

        {/* ── Resultado de importación ── */}
        <Dialog open={showImportResult} onOpenChange={setShowImportResult}>
          <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <FileSpreadsheet className="w-5 h-5 text-emerald-600" /> Resultado de Importación
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-emerald-50 rounded-lg p-3 text-center">
                  <p className="text-2xl font-bold text-emerald-700">{importResult?.inserted ?? 0}</p>
                  <p className="text-xs text-emerald-600 font-medium">Registros creados</p>
                </div>
                <div className="bg-red-50 rounded-lg p-3 text-center">
                  <p className="text-2xl font-bold text-red-700">{importResult?.errors?.length ?? 0}</p>
                  <p className="text-xs text-red-600 font-medium">Errores</p>
                </div>
              </div>
              {importResult?.errors && importResult.errors.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-red-700 uppercase mb-2">Errores por fila</p>
                  <div className="bg-red-50 rounded-lg divide-y divide-red-100 max-h-48 overflow-y-auto">
                    {importResult.errors.map((e, i) => (
                      <div key={i} className="px-3 py-2 text-xs">
                        <span className="font-semibold text-red-800">{e.row > 0 ? `Fila ${e.row}` : "Producto"}</span>
                        <span className="text-red-600 ml-2">({e.code})</span>
                        <p className="text-red-500 mt-0.5">{e.error}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {importResult?.data && importResult.data.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-emerald-700 uppercase mb-2">Registros importados</p>
                  <div className="bg-emerald-50 rounded-lg divide-y divide-emerald-100 max-h-48 overflow-y-auto">
                    {importResult.data.map((d, i) => (
                      <div key={i} className="px-3 py-2 flex items-center justify-between text-xs">
                        <div>
                          <span className="font-semibold text-emerald-800">{d.code}</span>
                          <span className="text-emerald-600 ml-2">{d.productName}</span>
                        </div>
                        <span className="font-bold text-emerald-700">{d.quantity}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowImportResult(false)}>Cerrar</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

      </div>
    </AppLayout>
  );
}
