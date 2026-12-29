import { describe, expect, it } from "vitest";
import { productCategory } from "../lib/product-category.js";

describe("productCategory", () => {
  it("separa por código lo que NOW trae como Químicos", () => {
    expect(productCategory({ code: "0200-0001", category: "Químicos" })).toBe("Colorante");
    expect(productCategory({ code: "0299-0150", category: "Químicos" })).toBe("Colorante");
    expect(productCategory({ code: "0199-0001", category: "Químicos" })).toBe("Auxiliar");
    expect(productCategory({ code: "0300-0001", category: null })).toBe("Auxiliar");
  });
  it("respeta lo que diga el maestro", () => {
    expect(productCategory({ code: "0500-0001", category: "Colorante" })).toBe("Colorante");
    expect(productCategory({ code: "0250-0001", category: "AUXILIARES" })).toBe("Auxiliar");
  });
});
