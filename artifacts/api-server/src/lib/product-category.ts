export type ProductCategory = "Colorante" | "Auxiliar";

/**
 * Colorante o auxiliar. Los productos que llegan de NOW entran al maestro como
 * "Químicos", así que se separan por código: 0200 a 0299 son colorantes.
 * Si el maestro ya dice colorante o auxiliar, manda el maestro.
 */
export function productCategory(product: { code: string; category?: string | null }): ProductCategory {
  const registered = product.category ?? "";
  if (/colorante/i.test(registered)) return "Colorante";
  if (/auxiliar/i.test(registered)) return "Auxiliar";
  const prefix = Number(product.code.replace(/[^0-9]/g, "").slice(0, 4));
  return prefix >= 200 && prefix <= 299 ? "Colorante" : "Auxiliar";
}
