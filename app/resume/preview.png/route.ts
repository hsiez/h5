import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

export const dynamic = "force-static";

// Render once per build so phones need neither a PDF plugin nor a JS worker.
export async function GET() {
  const bytes = await readFile(join(process.cwd(), "public/resume-2027.pdf"));
  const task = getDocument({ data: new Uint8Array(bytes) });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 3 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      viewport,
    }).promise;
    return new Response(new Uint8Array(await canvas.encode("png")), {
      headers: { "Content-Type": "image/png" },
    });
  } finally {
    await task.destroy();
  }
}
