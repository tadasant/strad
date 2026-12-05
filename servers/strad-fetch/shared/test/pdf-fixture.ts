/**
 * Tiny PDFs built byte by byte, so the suite needs no fixture file and commits
 * no real document. One page kind per argument:
 *
 *   { scan: { width, height } }  a page that is one 8-bit gray image and no
 *                                text — the shape of every recorded deed
 *   { ccitt: { width, height } } a page that is one CCITT Group 4 image, all
 *                                white — the compression real fax scans use,
 *                                whose decoder PDF.js loads only on request
 *   { text: "..." }              a born-digital page: Helvetica text, no image
 *
 * `rotate` sets the page's /Rotate.
 */
export type FixturePage =
  | { scan: { width: number; height: number }; rotate?: number }
  | { ccitt: { width: number; height: number }; rotate?: number }
  | { text: string; rotate?: number };

export function buildPdf(pages: FixturePage[]): Uint8Array {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return objects.length;
  };
  const catalog = add(''); // filled below
  const pagesObj = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids: number[] = [];

  for (const page of pages) {
    const rotate = page.rotate ? ` /Rotate ${page.rotate}` : '';
    if ('scan' in page) {
      const { width, height } = page.scan;
      // A dark band across the top quarter and white below: an image whose
      // orientation a test can check after rotation.
      const pixels = Buffer.alloc(width * height, 0xff);
      for (let y = 0; y < Math.floor(height / 4); y++)
        pixels.fill(0x00, y * width, (y + 1) * width);
      const img = add(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
            'latin1'
          ),
          pixels,
          Buffer.from('\nendstream', 'latin1'),
        ])
      );
      const draw = `q 612 0 0 792 0 0 cm /Im0 Do Q`;
      const content = add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792]${rotate} /Resources << /XObject << /Im0 ${img} 0 R >> >> /Contents ${content} 0 R >>`
        )
      );
    } else if ('ccitt' in page) {
      const { width, height } = page.ccitt;
      // Group 4 codes a row against the one above it. An all-white row under an
      // all-white reference is one vertical-mode V0 code, the bit `1`, so the
      // whole image is `height` one-bits.
      const data = Buffer.alloc(Math.ceil(height / 8), 0xff);
      const img = add(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${width} /Rows ${height} >> /Length ${data.length} >>\nstream\n`,
            'latin1'
          ),
          data,
          Buffer.from('\nendstream', 'latin1'),
        ])
      );
      const draw = `q 612 0 0 792 0 0 cm /Im0 Do Q`;
      const content = add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792]${rotate} /Resources << /XObject << /Im0 ${img} 0 R >> >> /Contents ${content} 0 R >>`
        )
      );
    } else {
      const escaped = page.text.replace(/([\\()])/g, '\\$1');
      const draw = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
      const content = add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
      kids.push(
        add(
          `<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792]${rotate} /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`
        )
      );
    }
  }
  objects[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
  objects[pagesObj - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`,
    'latin1'
  );

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    parts.push(chunk);
    at += chunk.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return new Uint8Array(Buffer.concat(parts));
}
