import { jsPDF } from "jspdf";
import type { CycleProduct } from "./inventory-cycle-board";

/** Hoja para llevar al almacén y anotar a mano el conteo de los primeros 10 productos. */
export function exportCountSheetPdf(list: CycleProduct[], rangeLabel: string): void {
  const products = list.slice(0, 10);
  if (products.length === 0) return;

  const now = new Date();
  const dateParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Lima",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now).reduce<Record<string, string>>((parts, part) => {
    parts[part.type] = part.value;
    return parts;
  }, {});
  const fileDate = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  const displayDate = new Intl.DateTimeFormat("es-PE", {
    timeZone: "America/Lima",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(now);
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 10;
  const columns = [
    { title: "Código", width: 20 },
    { title: "Descripción", width: 49 },
    { title: "Último\nconsumo", width: 25 },
    { title: "Saldo\nsistema", width: 28 },
    { title: "Lote\n(20 dígitos)", width: 43 },
    { title: "¿Tiene\netiqueta?", width: 24 },
    { title: "Peso\nfísico", width: 30 },
    { title: "Tara", width: 20 },
    { title: "Ubicación", width: 38 },
  ];
  const headerY = 41;
  const headerHeight = 14;
  const rowHeight = 13.5;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.setTextColor(15, 23, 42);
  doc.text("INVENTARIO DE QUÍMICOS", margin, 18);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(`Almacén Q1  ·  Fecha: ${displayDate}`, margin, 26);
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text(doc.splitTextToSize(`${products.length} productos  ·  Selección: ${rangeLabel}`, pageWidth - margin * 2)[0], margin, 33);
  doc.text("Marque si tiene etiqueta; anote el lote, el peso físico y la tara. Use la ubicación para encontrar cada producto.", margin, 39);

  let x = margin;
  for (const column of columns) {
    doc.setFillColor(15, 118, 110);
    doc.setDrawColor(148, 163, 184);
    doc.rect(x, headerY, column.width, headerHeight, "FD");
    doc.setTextColor(255, 255, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    const isMultiline = column.title.includes("\n");
    const textY = isMultiline ? headerY + 4.5 : headerY + 8.5;
    doc.text(column.title, x + column.width / 2, textY, {
      align: "center",
      maxWidth: column.width - 4,
    });
    x += column.width;
  }

  products.forEach((product, index) => {
    const y = headerY + headerHeight + index * rowHeight;
    const cells = [
      product.code,
      product.productName,
      product.currentUltimoConsumo && product.currentUltimoConsumo > "2013-01-01"
        ? product.currentUltimoConsumo
        : "Sin fecha",
      product.currentQuantity === null
        ? "Sin saldo"
        : `${product.currentQuantity.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${product.unit}`,
      "",
      "",
      "",
      "",
      product.location?.trim() || "Sin ubicación",
    ];
    let cellX = margin;
    doc.setDrawColor(55, 65, 81);
    doc.setLineWidth(0.45);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    doc.setTextColor(15, 23, 42);
    columns.forEach((column, columnIndex) => {
      doc.setFillColor(index % 2 === 0 ? 255 : 248, index % 2 === 0 ? 255 : 250, index % 2 === 0 ? 255 : 252);
      doc.rect(cellX, y, column.width, rowHeight, "FD");
      if (columnIndex < 4) {
        const value = cells[columnIndex] ?? "";
        const lines = doc.splitTextToSize(value, column.width - 4).slice(0, 2);
        doc.text(lines, cellX + 2, y + 4.5);
      } else if (columnIndex === 5) {
        const checkboxSize = 4;
        doc.setDrawColor(71, 85, 105);
        doc.rect(
          cellX + (column.width - checkboxSize) / 2,
          y + (rowHeight - checkboxSize) / 2,
          checkboxSize,
          checkboxSize,
          "S",
        );
      } else if (columnIndex === 8) {
        const value = cells[columnIndex] ?? "Sin ubicación";
        const lines = doc.splitTextToSize(value, column.width - 4).slice(0, 2);
        doc.text(lines, cellX + 2, y + 4.5);
      }
      cellX += column.width;
    });
  });

  const footerY = headerY + headerHeight + products.length * rowHeight + 7;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text("Pesador:", margin, footerY);
  doc.text("Firma:", pageWidth / 2 + 10, footerY);
  doc.setDrawColor(15, 23, 42);
  doc.setLineWidth(0.65);
  doc.line(margin + 22, footerY + 2, pageWidth / 2 - margin, footerY + 2);
  doc.line(pageWidth / 2 + 27, footerY + 2, pageWidth - margin, footerY + 2);
  doc.save(`Inventario_Quimicos_Q1_${fileDate}.pdf`);
}
