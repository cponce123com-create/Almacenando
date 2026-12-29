/** Antigüedad del último consumo que reporta NOW. */
import { todayPeru } from "@/lib/date";

export function daysSinceConsumption(date: string | null | undefined): number | null {
  // NOW usa 2013-01-01 como fecha provisional cuando no hay consumo confiable.
  if (!date || date <= "2013-01-01") return null;
  const days = Math.floor((Date.parse(`${todayPeru()}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
  return Number.isFinite(days) ? Math.max(0, days) : null;
}

export const AGES = ["Menos de 3 meses", "3 a 6 meses", "6 a 9 meses", "9 a 12 meses", "Más de 12 meses", "Sin fecha"];
export function ageRange(date: string | null | undefined): string {
  const days = daysSinceConsumption(date);
  if (days === null) return "Sin fecha";
  return AGES[days < 90 ? 0 : days < 180 ? 1 : days < 270 ? 2 : days < 365 ? 3 : 4]!;
}

export function consumptionAge(date: string | null | undefined): string {
  const days = daysSinceConsumption(date);
  if (days === null) return "Sin fecha";
  if (days === 0) return "Hoy";
  if (days < 60) return `Hace ${days} ${days === 1 ? "día" : "días"}`;
  return `Hace ${Math.floor(days / 30.44)} meses`;
}
