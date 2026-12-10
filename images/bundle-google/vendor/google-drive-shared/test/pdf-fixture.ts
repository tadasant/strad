/**
 * Synthetic PDFs, built byte by byte, so no document is committed. One object
 * per page:
 *
 *   { text }            a born-digital page: Helvetica text, no picture
 *   { scan: true }      one gray image (dark band on top), no text: a scan
 *   { ccitt: true }     one CCITT Group 4 image, all black: a fax scan, whose
 *                       decoder is a separate file PDF.js loads
 *   { ocr }             a scan with an invisible text layer over it
 *   { figure }          text, and a small image beside it
 *   { field }           text, and a form field filled in with this value
 *   {}                  an empty page
 */
export interface FixturePage {
  text?: string;
  scan?: boolean;
  ccitt?: boolean;
  ocr?: string;
  figure?: string;
  field?: string;
  /** Claimed pixel width of the scan, for an image past the decode limit. */
  width?: number;
}

export function buildPdf(pages: FixturePage[]): Uint8Array {
  const objects: Buffer[] = [];
  const add = (body: string | Buffer): number => objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
  const stream = (dict: string, data: Buffer): number =>
    add(Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]));
  const show = (text: string, mode = 0) => `BT ${mode} Tr /F1 12 Tf 72 720 Td (${text.replace(/([\\()])/g, "\\$1")}) Tj ET`;

  add(""); // catalog
  add(""); // page tree
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids: number[] = [];
  const fields: number[] = [];

  for (const page of pages) {
    let content = "";
    let xobject = "";
    let annots = "";
    if (page.scan || page.ocr !== undefined || page.figure !== undefined) {
      const w = page.width ?? 60;
      const h = 80;
      const pixels = Buffer.alloc(60 * h, 0xff);
      pixels.fill(0x00, 0, 60 * 20);
      const image = stream(`/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8`, pixels);
      xobject = `/XObject << /Im0 ${image} 0 R >>`;
      content = page.figure === undefined ? "q 612 0 0 792 0 0 cm /Im0 Do Q " : "q 100 0 0 100 72 300 cm /Im0 Do Q ";
    }
    if (page.ccitt) {
      // With /BlackIs1 an all-"white" Group 4 image paints black. Each row under
      // an identical one is the single bit 1.
      const image = stream(
        "/Type /XObject /Subtype /Image /Width 64 /Height 80 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 64 /Rows 80 /BlackIs1 true >>",
        Buffer.alloc(10, 0xff),
      );
      xobject = `/XObject << /Im0 ${image} 0 R >>`;
      content = "q 612 0 0 792 0 0 cm /Im0 Do Q ";
    }
    const text = page.text ?? page.figure ?? (page.field === undefined ? undefined : "A form with one field, whose printed label is this sentence.");
    if (text !== undefined) content += show(text);
    if (page.ocr !== undefined) content += show(page.ocr, 3);
    if (page.field !== undefined) {
      const look = stream(
        `/Type /XObject /Subtype /Form /BBox [0 0 200 20] /Resources << /Font << /F1 ${font} 0 R >> >>`,
        Buffer.from(`BT /F1 12 Tf 2 5 Td (${page.field}) Tj ET`, "latin1"),
      );
      const field = add(
        `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (${page.field}) /Rect [72 600 272 620] /F 4 /AP << /N ${look} 0 R >> >>`,
      );
      fields.push(field);
      annots = `/Annots [${field} 0 R]`;
    }
    const contents = stream("", Buffer.from(content, "latin1"));
    kids.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> ${xobject} >> /Contents ${contents} 0 R ${annots} >>`,
      ),
    );
  }
  const form = fields.length > 0 ? ` /AcroForm << /Fields [${fields.map((f) => `${f} 0 R`).join(" ")}] >>` : "";
  objects[0] = Buffer.from(`<< /Type /Catalog /Pages 2 0 R${form} >>`, "latin1");
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`, "latin1");

  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let at = parts[0].length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(chunk);
    at += chunk.length;
  });
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`,
      "latin1",
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}
