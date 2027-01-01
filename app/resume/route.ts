import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const dynamic = "force-static";

export async function GET() {
  const pdf = await readFile(join(process.cwd(), "app/resume/resume.pdf"));
  return new Response(pdf, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'inline; filename="Harley_Siezar_Resume_2027.pdf"',
    },
  });
}
