export const metadata = { title: "Résumé — Harley Siezar" };

const resume = "/resume-2027.pdf";

export default function ResumePage() {
  return (
    <object
      data={`${resume}#navpanes=0`}
      type="application/pdf"
      aria-label="Harley Siezar’s résumé"
      className="h-dvh w-full"
    >
      <a href={resume} className="block p-6 underline">
        Open résumé PDF
      </a>
    </object>
  );
}
