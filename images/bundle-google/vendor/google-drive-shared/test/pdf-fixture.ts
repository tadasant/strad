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
 *   { hidden }          invisible text, beside whatever else the page has
 *   { note }            text, and this typed onto the page as an annotation
 *   { dropdown: true }  text, and a dropdown nobody has chosen from
 *   {}                  an empty page
 */
export interface FixturePage {
  text?: string;
  scan?: boolean;
  ccitt?: boolean;
  ocr?: string;
  figure?: string;
  field?: string;
  hidden?: string;
  note?: string;
  dropdown?: boolean;
  /** The page's size in points. Letter by default. */
  size?: [number, number];
  /** Claimed pixel width of the scan, for an image past the decode limit. */
  width?: number;
}

/** `claimedPages` forges the page count, as a hostile file can. */
export function buildPdf(pages: FixturePage[], claimedPages?: number): Uint8Array {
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
    if (page.hidden !== undefined) content += show(page.hidden, 3);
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
    if (page.note !== undefined) {
      annots = `/Annots [${add(`<< /Type /Annot /Subtype /FreeText /Contents (${page.note}) /DA (/F1 12 Tf 0 g) /Rect [72 600 272 620] /F 4 >>`)} 0 R]`;
    }
    if (page.dropdown) {
      const field = add("<< /Type /Annot /Subtype /Widget /FT /Ch /Ff 131072 /T (pick) /Opt [(one) (two)] /Rect [72 600 272 620] /F 4 >>");
      fields.push(field);
      annots = `/Annots [${field} 0 R]`;
    }
    const contents = stream("", Buffer.from(content, "latin1"));
    kids.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${(page.size ?? [612, 792]).join(" ")}] /Resources << /Font << /F1 ${font} 0 R >> ${xobject} >> /Contents ${contents} 0 R ${annots} >>`,
      ),
    );
  }
  const form = fields.length > 0 ? ` /AcroForm << /Fields [${fields.map((f) => `${f} 0 R`).join(" ")}] >>` : "";
  objects[0] = Buffer.from(`<< /Type /Catalog /Pages 2 0 R${form} >>`, "latin1");
  let tree = kids;
  if (claimedPages !== undefined) {
    // PDF.js checks that the last page exists and takes the rest of the count on
    // trust, so the lie is told about the pages before it.
    const last = kids[kids.length - 1];
    tree = [add(`<< /Type /Pages /Parent 2 0 R /Kids [${last} 0 R] /Count ${claimedPages - 1} >>`), last];
  }
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${tree.map((k) => `${k} 0 R`).join(" ")}] /Count ${claimedPages ?? kids.length} >>`,
    "latin1",
  );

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
