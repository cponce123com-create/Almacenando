import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { momentLabel } from "@/lib/date";

describe("momentLabel", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-12-30T02:00:00Z"); }); // 29/12, 9 p. m. en Perú
  afterEach(() => vi.useRealTimers());
  it("usa el día de Perú, no el de UTC", () => {
    expect(momentLabel("2026-12-30T01:15:00Z")).toBe("Hoy 8:15 pm");
    expect(momentLabel("2026-12-29T03:00:00Z")).toBe("Ayer 10:00 pm");
    expect(momentLabel("2026-12-26T14:05:00Z", "2026-12-26")).toBe("26/12 9:05 am");
  });
  it("si la fecha se puso a mano, manda esa fecha", () => {
    expect(momentLabel("2026-12-29T15:00:00Z", "2026-12-15")).toBe("15/12");
    expect(momentLabel("", "2025-12-15")).toBe("15/12/2025");
    expect(momentLabel(null)).toBe("Sin fecha");
  });
});
