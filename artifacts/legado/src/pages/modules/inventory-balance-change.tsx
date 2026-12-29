/**
 * inventory-balance-change.tsx — el saldo de NOW ya no es el que usó el conteo.
 * Muestra cómo queda la diferencia y permite comparar con el último saldo sin pesar otra vez.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { apiJson, refreshCountQueries, type BalanceChange } from "./inventory-partials";

const fmt = (value: number) => value.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const signed = (value: number) => Math.abs(value) < 0.0005 ? "0" : `${value > 0 ? "+" : ""}${fmt(value)}`;

export function BalanceChangePanel({ recordId, unit, counted, before, change, canUpdate, onUpdated }: {
  recordId: string; unit: string;
  /** Total pesado del producto, con todas sus partes. */
  counted: number;
  /** Saldo con el que se comparó. */
  before: number;
  change: BalanceChange;
  /** Cambiar el saldo de un conteo es de supervisor o administrador. */
  canUpdate: boolean;
  onUpdated: (balance: number) => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const update = useMutation({
    mutationFn: () => apiJson(`/api/inventory/${recordId}/refresh-balance`, { method: "POST" }) as Promise<{ previousBalance: number; difference: number | null }>,
    onSuccess: saved => {
      refreshCountQueries(qc);
      toast({
        title: "Saldo actualizado",
        description: `Nuevo saldo: ${fmt(saved.previousBalance)} ${unit}.${saved.difference === null ? "" : ` Diferencia: ${signed(saved.difference)} ${unit}.`}`,
      });
      onUpdated(saved.previousBalance);
    },
    onError: (e: Error) => toast({ title: "No se pudo actualizar el saldo", description: e.message, variant: "destructive", duration: 8000 }),
  });
  const same = Math.abs(change.quantity - before) < 0.0005;
  const columns = [["Al contar", before], [`NOW${change.balanceDate ? ` al ${change.balanceDate}` : " ahora"}`, change.quantity]] as const;
  return (
    <section aria-label="Cambio de saldo" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      <p className="flex items-start gap-2 font-semibold">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
        {same ? "NOW registró un consumo, pero el saldo es el mismo" : `El saldo de NOW cambió ${signed(change.quantity - before)} ${unit}`}
      </p>
      <table className="mt-2 w-full border-collapse rounded-md bg-white text-right">
        <thead>
          <tr className="text-xs text-slate-600">
            <td />
            {columns.map(([title]) => <th key={title} scope="col" className="px-3 pt-2 font-medium">{title}</th>)}
          </tr>
        </thead>
        <tbody className="font-mono tabular-nums text-slate-900">
          <tr><th scope="row" className="px-3 py-1 text-left font-sans font-normal text-slate-600">Saldo</th>{columns.map(([title, value]) => <td key={title} className="px-3 py-1">{fmt(value)}</td>)}</tr>
          <tr><th scope="row" className="px-3 py-1 text-left font-sans font-normal text-slate-600">Contado</th>{columns.map(([title]) => <td key={title} className="px-3 py-1">{fmt(counted)}</td>)}</tr>
          <tr className="font-bold"><th scope="row" className="px-3 pb-2 pt-1 text-left font-sans font-semibold text-slate-800">Diferencia</th>{columns.map(([title, value]) => <td key={title} className="px-3 pb-2 pt-1">{signed(counted - value)}</td>)}</tr>
        </tbody>
      </table>
      <p className="mt-2 text-xs">
        {change.ultimoConsumo && `Último consumo: ${change.ultimoConsumo}. `}
        Actualiza si ese consumo ya había salido cuando pesaste. Si salió después de pesar, la diferencia nueva no sería real: conviene recontar.
      </p>
      {canUpdate
        ? <Button type="button" className="mt-3 h-11 w-full bg-amber-700 text-white hover:bg-amber-800" disabled={update.isPending} onClick={() => update.mutate()}>
          {update.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />} Actualizar saldo a {fmt(change.quantity)} {unit}
        </Button>
        : <p className="mt-2 text-xs font-medium">Un supervisor o administrador puede actualizar el saldo.</p>}
    </section>
  );
}
