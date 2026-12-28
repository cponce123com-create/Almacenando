// ── Extracted sub-components, types, and helpers for the Inventory page ──────
// Keeping this file separate reduces inventory.tsx from ~906 to ~600 lines
// and makes each sub-component independently testable.

import { todayPeru } from "@/lib/date";
import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { getAuthHeaders, refreshAccessToken } from "@/hooks/use-auth";
import { photoSrc } from "@/lib/photo";
import { Search, X, ChevronsUpDown, ImageOff, Box, PackageX, CheckCircle2, AlertTriangle, TrendingUp, TrendingDown, ClipboardList, Loader2, Camera } from "lucide-react";

// ── Shared types ──────────────────────────────────────────────────────────────

export interface Product { id: string; code: string; name: string; unit: string; warehouse: string; type?: string | null; }
export interface InventoryBox {
  id: string; inventoryRecordId: string; boxNumber: number;
  weight: string | null; tare?: string | null; lot: string | null; photoUrl: string | null; createdAt: string;
}
export interface InventoryRecord {
  id: string; warehouse: string; productId: string; recordDate: string;
  previousBalance: number; inputs: number; outputs: number; finalBalance: number;
  physicalCount?: number | null; photoUrl?: string | null;
  location?: string | null; locationId?: string | null; notes?: string | null;
  responsible?: string | null; missingLabel?: boolean | null;
  registeredBy: string; createdAt: string; boxes?: InventoryBox[];
  lastConsumptionDate?: string | null;
  roundId?: string | null; cycleId?: string | null;
  /** Fecha en que un reconteo reemplazó este registro. */
  supersededAt?: string | null;
  /** Conteo del producto sumando todas sus partes. */
  countGroup?: { total: number; parts: number; systemBalance: number; difference: number } | null;
}
export interface ProductCount {
  cycle: { id: string; name: string } | null;
  parts: Array<{ id: string; recordDate: string; physicalCount: number; location: string | null; countedBy: string | null }>;
  total: number;
  systemBalance: number | null;
  balanceDate: string | null;
  /** NOW reportó consumo después del conteo: hay que pesar todo otra vez. */
  needsRecount: boolean;
}
export type CountMode = "add" | "replace";
export interface InventoryStats {
  totalProducts: number; withoutRecords: number; exact: number;
  withDifference: number; surplus: number; shortage: number;
}
export interface BalanceRecord {
  id: string; warehouse: string; type?: string | null; code: string; quantity: string; productDescription: string; unit: string; balanceDate: string;
  ultimoConsumo?: string | null;
}
export interface BoxEntry {
  weight: string;   // peso bruto (lo que ingresa el usuario)
  tare: string;     // tara seleccionada (ej: "1.8", "2")
  customTare?: string;
  netWeight: string; // calculado: weight - tare
  lot: string;
  sourceBoxNumber?: number; // número previo al editar, para mantener asociada su foto
}

// ── Shared constants ──────────────────────────────────────────────────────────

export const WAREHOUSES = ["QA", "Q1", "QP", "QL", "QC", "QD"] as const;
export const NUM_BOXES = 2;

/** Taras predefinidas para el dropdown */
export const TARE_PRESETS = [
  { label: "Sin tara", value: "0" },
  { label: "1.5 kg", value: "1.5" },
  { label: "1.8 kg (Colorantes)", value: "1.8" },
  { label: "2 kg", value: "2" },
  { label: "4 kg", value: "4" },
  { label: "6 kg", value: "6" },
  { label: "10 kg", value: "10" },
  { label: "Otro…", value: "otro" },
] as const;

/**
 * Determina si un código de producto está en el rango de colorantes
 * (0200-0000 a 0299-9999) y devuelve la tara automática de 1.8 kg.
 */
export function getAutoTare(code: string): number | null {
  // Extraer los primeros 4 dígitos del código (ej: "0200-0000" → "0200")
  const prefix = code.replace(/[^0-9]/g, "").slice(0, 4);
  if (!prefix || prefix.length < 4) return null;
  const num = Number(prefix);
  if (num >= 200 && num <= 299) return 1.8;
  return null;
}

export const newBox = (tare = ""): BoxEntry => ({ weight: "", tare, customTare: "", netWeight: "0.000", lot: "" });

/** Identifica un formulario: si se reenvía por un corte de red, el servidor no lo guarda dos veces. */
export const newRequestId = () =>
  `${Date.now().toString(36)}-${Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("")}`;

/** Calcula el peso neto = bruto - tara */
export function calcNetWeight(gross: string, tare: string): string {
  const g = parseFloat(gross) || 0;
  const t = parseFloat(tare) || 0;
  return Math.max(0, g - t).toFixed(3);
}

// Stable empty arrays — avoids recreating references on every render
export const EMPTY_PRODUCTS: Product[] = [];
export const EMPTY_BALANCES: BalanceRecord[] = [];

export const today = () => todayPeru();
export const emptyBoxes = (): BoxEntry[] =>
  Array.from({ length: NUM_BOXES }, () => newBox());

// ── Helpers ───────────────────────────────────────────────────────────────────

export function sinMovimiento(dateStr: string | null | undefined): { label: string; color: string; bg: string; pill: string } {
  if (!dateStr) return { label: "—", color: "text-slate-300", bg: "bg-slate-50", pill: "bg-slate-100 text-slate-400" };
  const d = new Date(dateStr + "T00:00:00");
  if (isNaN(d.getTime())) return { label: "—", color: "text-slate-300", bg: "bg-slate-50", pill: "bg-slate-100 text-slate-400" };
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days < 0) return { label: "—", color: "text-slate-300", bg: "bg-slate-50", pill: "bg-slate-100 text-slate-400" };
  const months = days / 30.44;
  if (months < 6) return { label: `${Math.round(months)}m`, color: "text-emerald-600", bg: "bg-emerald-50", pill: "bg-emerald-100 text-emerald-700" };
  if (months < 12) return { label: `${Math.round(months)}m`, color: "text-amber-500", bg: "bg-amber-50", pill: "bg-amber-100 text-amber-700" };
  const years = Math.floor(months / 12);
  const rem = Math.floor(months % 12);
  const label = rem > 0 ? `${years}a ${rem}m` : `${years}a`;
  return { label, color: "text-red-500", bg: "bg-red-50", pill: "bg-red-100 text-red-700" };
}

// ── Token refresh helper (shared between apiJson / apiForm) ──────────────────
const tryRefreshTokenOnce = refreshAccessToken;

export const apiJson = async (path: string, opts?: RequestInit) => {
  const doFetch = (headers: Record<string, string>) =>
    fetch(path, { ...opts, headers: { ...headers, ...(opts?.headers ?? {}) } });

  let res = await doFetch(getAuthHeaders());

  if (res.status === 401) {
    const refreshed = await tryRefreshTokenOnce();
    if (refreshed) res = await doFetch(getAuthHeaders());
  }

  if (!res.ok) {
    if (res.status === 429) {
      throw new Error("Demasiadas solicitudes. Espera unos segundos e intenta de nuevo.");
    }
    const e = await res.json().catch(() => ({}));
    throw new Error(e.error ?? "Error en el servidor");
  }
  return res.json();
};

export const apiForm = async (path: string, formData: FormData, method = "POST") => {
  const doFetch = (headers: Record<string, string>) =>
    fetch(path, { method, headers, body: formData });

  let res = await doFetch(getAuthHeaders());

  if (res.status === 401) {
    const refreshed = await tryRefreshTokenOnce();
    if (refreshed) res = await doFetch(getAuthHeaders());
  }

  if (!res.ok) {
    if (res.status === 429) {
      throw new Error("Demasiadas solicitudes. Espera unos segundos e intenta de nuevo.");
    }
    const e = await res.json().catch(() => ({}));
    throw new Error(e.error ?? "Error en el servidor");
  }
  return res.json();
};

// ── BarcodeScanner ─────────────────────────────────────────────────────────────
// Uses html5-qrcode to scan barcodes from the camera in real-time.
// When a barcode is detected, matches it against the products list by code.

export function BarcodeScanner({ products, onProductFound, onClose }: {
  products: Product[];
  onProductFound: (productId: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [status, setStatus] = useState<"initializing" | "scanning" | "found" | "error">("initializing");
  const [foundProduct, setFoundProduct] = useState<Product | null>(null);
  const [barcodeInput, setBarcodeInput] = useState("");

  // ── Helper: match barcode against products ──────────────────────────────
  const findProduct = useCallback((rawCode: string): Product | undefined => {
    const clean = rawCode.trim();
    return products.find(p =>
      p.code === clean ||
      p.code.replace(/[^0-9]/g, "") === clean.replace(/[^0-9]/g, "")
    );
  }, [products]);

  // ── On product found ────────────────────────────────────────────────────
  const handleFound = useCallback((product: Product) => {
    setFoundProduct(product);
    setStatus("found");
    onProductFound(product.id);
    // Stop camera
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop());
      streamRef.current = null;
    }
    if (scanTimerRef.current) {
      clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
  }, [onProductFound]);

  // ── Start camera + scanning ─────────────────────────────────────────────
  useEffect(() => {
    if (!("getUserMedia" in navigator)) {
      setStatus("error");
      return;
    }

    let mounted = true;

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment", width: { min: 320, ideal: 640 }, height: { min: 240, ideal: 480 } },
        });
        if (!mounted) { stream.getTracks().forEach(t => t.stop()); return; }

        streamRef.current = stream;

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }

        if (!mounted) return;
        setStatus("scanning");

        // ── BarcodeDetector API (native, Chrome Android 85+) ──────────
        const canDetect = "BarcodeDetector" in window;
        const detector = canDetect
          ? new (window as any).BarcodeDetector({ formats: ["ean_13", "ean_8", "code_128", "code_39", "code_93", "codabar", "itf", "qr_code", "upc_a", "upc_e", "data_matrix", "pdf417", "aztec"] })
          : null;

        if (canDetect && detector) {
          scanTimerRef.current = setInterval(async () => {
            if (!videoRef.current || !mounted) return;
            try {
              const barcodes = await detector.detect(videoRef.current);
              for (const b of barcodes) {
                const match = findProduct(b.rawValue);
                if (match && mounted) { handleFound(match); break; }
              }
            } catch { /* detection frame error — skip */ }
          }, 500);
        } else {
          // No native detector — keep camera on, manual input needed
          // The user will type the barcode manually below
        }
      } catch (err) {
        if (mounted) setStatus("error");
      }
    })();

    return () => {
      mounted = false;
      if (scanTimerRef.current) { clearInterval(scanTimerRef.current); scanTimerRef.current = null; }
      if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null; }
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Manual barcode input fallback
  const handleManualBarcode = (code: string) => {
    const match = findProduct(code);
    if (match) {
      handleFound(match);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 overflow-hidden">
      {/* Scanner viewport */}
      <div className="relative bg-black rounded-t-xl overflow-hidden">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className="w-full object-cover"
          style={{ minHeight: "180px", maxHeight: "220px" }}
        />
        {status === "initializing" && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/60">
            <div className="flex flex-col items-center gap-2 text-white">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-xs">Iniciando cámara…</span>
            </div>
          </div>
        )}
        {status === "error" && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/60">
            <div className="flex flex-col items-center gap-2 text-white text-center px-4">
              <Camera className="w-6 h-6 text-slate-400" />
              <span className="text-xs">Cámara no disponible</span>
              <span className="text-[10px] text-slate-400">Ingresa el código manualmente abajo</span>
            </div>
          </div>
        )}
        {status === "found" && foundProduct && (
          <div className="absolute inset-0 flex items-center justify-center bg-emerald-900/80">
            <div className="flex flex-col items-center gap-1 text-white text-center px-4">
              <CheckCircle2 className="w-6 h-6 text-emerald-400" />
              <span className="text-sm font-bold">{foundProduct.code}</span>
              <span className="text-xs text-emerald-200 truncate max-w-full">{foundProduct.name}</span>
            </div>
          </div>
        )}
        {/* Scanning overlay border */}
        {status === "scanning" && (
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
            <div className="w-3/4 h-0.5 bg-emerald-500/70 animate-pulse rounded-full shadow-lg shadow-emerald-400/50" />
          </div>
        )}
        {/* Camera unavailable overlay (no native detector) */}
        {status === "scanning" && !("BarcodeDetector" in window) && (
          <div className="absolute top-2 left-2 right-2 flex items-center justify-center">
            <span className="text-[10px] text-white/70 bg-black/50 px-2 py-0.5 rounded-full">
              Escaneo automático no disponible — ingresa el código abajo
            </span>
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="bg-slate-50 px-4 py-3 space-y-2">
        {/* Manual barcode input */}
        <div className="relative">
          <Input
            type="text"
            inputMode="numeric"
            placeholder="Ingresa el código de barras…"
            value={barcodeInput}
            onChange={e => setBarcodeInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") handleManualBarcode(barcodeInput); }}
            className="h-9 text-sm pr-20"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="absolute right-1 top-1/2 -translate-y-1/2 h-7 text-xs"
            onClick={() => handleManualBarcode(barcodeInput)}
          >
            Buscar
          </Button>
        </div>

        {/* Bottom actions */}
        <div className="flex items-center justify-between">
          {foundProduct ? (
            <p className="text-xs text-emerald-700 font-medium truncate flex-1">
              ✓ {foundProduct.code} — {foundProduct.name}
            </p>
          ) : status === "scanning" ? (
            <p className="text-xs text-slate-400">Apunta la cámara al código de barras</p>
          ) : (
            <p className="text-xs text-slate-400">Busca el producto manualmente</p>
          )}
          <Button type="button" variant="ghost" size="sm" className="h-7 text-xs text-slate-500 hover:text-red-600"
            onClick={onClose}>
            <X className="w-3 h-3 mr-1" /> Cerrar
          </Button>
        </div>
      </div>
    </div>
  );
}

// ── ProductCombobox ───────────────────────────────────────────────────────────

export function ProductCombobox({ products, value, onChange }: {
  products: Product[]; value: string; onChange: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selected = products.find(p => p.id === value);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        if (!value) setQuery("");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [value]);

  const filtered = useMemo(() => {
    const q = query.toLowerCase().trim();
    if (!q) return products;
    return products.filter(p => p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
  }, [products, query]);

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
        <input
          ref={inputRef}
          type="text"
          className="w-full pl-9 pr-9 py-2 text-sm border border-input rounded-md bg-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-0 placeholder:text-muted-foreground"
          placeholder={selected ? "" : "Buscar por código o nombre..."}
          value={open ? query : (selected ? "" : query)}
          onFocus={() => { setOpen(true); setQuery(""); }}
          onChange={e => { setQuery(e.target.value); setOpen(true); }}
        />
        {selected && !open && (
          <div className="absolute inset-0 flex items-center pl-9 pr-9 pointer-events-none">
            <span className="text-sm text-slate-900 truncate">
              <span className="font-mono text-slate-500 text-xs mr-1">{selected.code}</span>
              {selected.name}
            </span>
          </div>
        )}
        {selected ? (
          <button type="button" onClick={() => { onChange(""); setQuery(""); setOpen(false); setTimeout(() => inputRef.current?.focus(), 0); }}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700">
            <X className="w-4 h-4" />
          </button>
        ) : (
          <ChevronsUpDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
        )}
      </div>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-slate-200 rounded-md shadow-lg max-h-60 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="px-4 py-3 text-sm text-slate-500 text-center">No se encontraron productos</div>
          ) : (
            filtered.map(p => (
              <button key={p.id} type="button"
                onClick={() => { onChange(p.id); setQuery(""); setOpen(false); }}
                className="w-full text-left px-4 py-2.5 text-sm hover:bg-slate-50 flex items-baseline gap-2 border-b border-slate-50 last:border-0">
                <span className="font-mono text-xs text-slate-400 shrink-0">{p.code}</span>
                <span className="text-slate-800 truncate">{p.name}</span>
                <span className="ml-auto text-xs text-slate-400 shrink-0">{p.unit}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// ── PhotoViewer ───────────────────────────────────────────────────────────────

export function PhotoViewer({ url, onClose }: { url: string; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70" onClick={onClose}>
      <div className="relative max-w-2xl w-full mx-4" onClick={e => e.stopPropagation()}>
        <button onClick={onClose}
          className="absolute -top-3 -right-3 bg-white rounded-full p-1 shadow-lg text-slate-700 hover:text-red-600">
          <X className="w-5 h-5" />
        </button>
        <img src={photoSrc(url)} alt="Foto de etiqueta" className="w-full rounded-xl shadow-2xl object-contain max-h-[80vh]" />
      </div>
    </div>
  );
}

// ── CoverageStats ─────────────────────────────────────────────────────────────

export function CoverageStats({ stats, isLoading, warehouse }: {
  stats: InventoryStats | undefined; isLoading: boolean; warehouse: string;
}) {
  if (isLoading) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[1, 2, 3].map(i => (
          <div key={i} className="bg-white rounded-xl border border-slate-100 p-4 animate-pulse">
            <div className="h-3 bg-slate-100 rounded w-2/3 mb-3" />
            <div className="h-8 bg-slate-100 rounded w-1/3" />
          </div>
        ))}
      </div>
    );
  }
  if (!stats) return null;

  const pctCovered = stats.totalProducts > 0
    ? Math.round(((stats.totalProducts - stats.withoutRecords) / stats.totalProducts) * 100)
    : 0;

  const cards = [
    {
      label: "Sin inventario registrado",
      sublabel: `${stats.totalProducts} productos en ${warehouse} · ${pctCovered}% cubiertos`,
      value: stats.withoutRecords,
      icon: <PackageX className="w-5 h-5 text-slate-400" />,
      bg: stats.withoutRecords === 0 ? "bg-emerald-50 border-emerald-100" : "bg-amber-50 border-amber-100",
      valueColor: stats.withoutRecords === 0 ? "text-emerald-700" : "text-amber-600",
      badge: stats.withoutRecords === 0
        ? <span className="text-xs font-medium text-emerald-600 bg-emerald-100 rounded-full px-2 py-0.5">✓ Todos cubiertos</span>
        : <span className="text-xs font-medium text-amber-600 bg-amber-100 rounded-full px-2 py-0.5">Pendientes</span>,
    },
    {
      label: "Conteo exacto",
      sublabel: "Físico coincide con sistema",
      value: stats.exact,
      icon: <CheckCircle2 className="w-5 h-5 text-emerald-500" />,
      bg: "bg-white border-slate-100",
      valueColor: "text-emerald-600",
      badge: null,
    },
    {
      label: "Con diferencia",
      sublabel: stats.withDifference > 0
        ? `${stats.surplus} sobrante${stats.surplus !== 1 ? "s" : ""} · ${stats.shortage} faltante${stats.shortage !== 1 ? "s" : ""}`
        : "Sin diferencias detectadas",
      value: stats.withDifference,
      icon: <AlertTriangle className="w-5 h-5 text-red-400" />,
      bg: stats.withDifference > 0 ? "bg-red-50 border-red-100" : "bg-white border-slate-100",
      valueColor: stats.withDifference > 0 ? "text-red-600" : "text-slate-400",
      badge: stats.withDifference > 0 ? (
        <span className="flex gap-2 text-xs">
          {stats.surplus > 0 && (
            <span className="font-medium text-blue-600 bg-blue-100 rounded-full px-2 py-0.5 flex items-center gap-1">
              <TrendingUp className="w-3 h-3" /> +{stats.surplus}
            </span>
          )}
          {stats.shortage > 0 && (
            <span className="font-medium text-red-600 bg-red-100 rounded-full px-2 py-0.5 flex items-center gap-1">
              <TrendingDown className="w-3 h-3" /> -{stats.shortage}
            </span>
          )}
        </span>
      ) : null,
    },
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
      {cards.map(card => (
        <div key={card.label} className={`rounded-xl border p-4 ${card.bg}`}>
          <div className="flex items-start justify-between mb-2">
            <div className="flex items-center gap-2">
              {card.icon}
              <p className="text-xs font-semibold text-slate-600">{card.label}</p>
            </div>
            {card.badge}
          </div>
          <p className={`text-3xl font-bold ${card.valueColor}`}>{card.value}</p>
          <p className="text-xs text-slate-400 mt-1">{card.sublabel}</p>
        </div>
      ))}
    </div>
  );
}

// ── BoxesDialog ───────────────────────────────────────────────────────────────

export function BoxesDialog({ record, productName, unit, onClose, onViewPhoto }: {
  record: InventoryRecord | null; productName: string; unit: string;
  onClose: () => void; onViewPhoto: (url: string) => void;
}) {
  if (!record) return null;
  const boxes = record.boxes ?? [];
  const activeBoxes = boxes.filter(b => b.weight || b.lot || b.photoUrl);
  return (
    <Dialog open={!!record} onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Box className="w-5 h-5 text-emerald-600" />
            Detalle de cajas
          </DialogTitle>
          <p className="text-sm text-slate-500 mt-0.5">{productName} · {record.recordDate}</p>
        </DialogHeader>
        {activeBoxes.length === 0 ? (
          <p className="text-sm text-slate-400 text-center py-8">No hay datos de cajas registrados</p>
        ) : (
          <div className="space-y-2 max-h-[60vh] overflow-y-auto">
            {activeBoxes.map(box => (
              <div key={box.id} className="flex items-center gap-3 bg-slate-50 rounded-lg px-4 py-3">
                <span className="text-xs font-bold text-slate-400 w-14">Caja {box.boxNumber}</span>
                <div className="flex-1 min-w-0">
                  {box.weight && (
                    <p className="text-sm font-semibold text-slate-800">
                      {calcNetWeight(box.weight, box.tare ?? "")} <span className="text-xs font-normal text-slate-500">{unit} netos</span>
                      {Number(box.tare) > 0 && <span className="ml-2 text-xs font-normal text-slate-400">bruto {parseFloat(box.weight).toFixed(2)} · tara {parseFloat(box.tare!).toFixed(2)}</span>}
                    </p>
                  )}
                  {box.lot && <p className="text-xs text-slate-500 truncate">{box.lot}</p>}
                </div>
                {box.photoUrl ? (
                  <button onClick={() => onViewPhoto(box.photoUrl!)}
                    className="shrink-0 w-12 h-12 rounded-lg overflow-hidden border border-slate-200 hover:opacity-80 transition-opacity">
                    <img src={photoSrc(box.photoUrl, 200)} alt="Foto caja" className="w-full h-full object-cover" />
                  </button>
                ) : (
                  <div className="shrink-0 w-12 h-12 rounded-lg bg-slate-100 flex items-center justify-center">
                    <ImageOff className="w-4 h-4 text-slate-300" />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cerrar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── ConteoPrevio ──────────────────────────────────────────────────────────────
// Muestra lo ya pesado del producto en el ciclo y pregunta si el nuevo peso se
// suma a esas partes o las reemplaza.

export function ConteoPrevio({ data, unit, mode, onModeChange }: {
  data: ProductCount; unit: string; mode: CountMode; onModeChange: (mode: CountMode) => void;
}) {
  if (data.parts.length === 0) return null;
  const options: Array<{ value: CountMode; label: string; help: string }> = [
    { value: "add", label: "Sumar a lo ya contado", help: "Estoy pesando otra parte del mismo producto." },
    { value: "replace", label: "Recontar desde cero", help: "Lo anterior queda en el historial, pero ya no cuenta." },
  ];
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 space-y-3">
      <div className="flex items-center gap-2">
        <ClipboardList className="w-4 h-4 text-amber-600" />
        <span className="text-sm font-semibold text-amber-900">
          Ya contado {data.cycle ? "en este ciclo" : "en esta fecha"}: {data.total.toFixed(3)} {unit}
        </span>
      </div>
      <ul className="space-y-1 text-xs text-slate-600">
        {data.parts.map(part => (
          <li key={part.id} className="flex flex-wrap gap-x-2">
            <span className="font-mono font-semibold text-slate-800">{part.physicalCount.toFixed(3)} {unit}</span>
            <span>{part.recordDate}</span>
            {part.location && <span>· {part.location}</span>}
            {part.countedBy && <span>· {part.countedBy}</span>}
          </li>
        ))}
      </ul>
      {data.needsRecount && (
        <p className="flex items-start gap-2 rounded bg-red-50 px-3 py-2 text-xs font-medium text-red-700">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          NOW reportó consumo después de este conteo. Conviene pesar todo el producto otra vez.
        </p>
      )}
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="sr-only">Qué hacer con lo ya contado</legend>
        {options.map(option => (
          <label key={option.value} className={`flex cursor-pointer items-start gap-2 rounded-md border bg-white px-3 py-2 ${mode === option.value ? "border-emerald-500 ring-1 ring-emerald-500" : "border-slate-200"}`}>
            <input type="radio" name="count-mode" className="mt-0.5" checked={mode === option.value} onChange={() => onModeChange(option.value)} />
            <span>
              <span className="block text-sm font-medium text-slate-900">{option.label}</span>
              <span className="block text-xs text-slate-500">{option.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
    </div>
  );
}
