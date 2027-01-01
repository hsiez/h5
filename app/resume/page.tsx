import { ResumePreview } from "./resume-preview";

export const metadata = { title: "Résumé — Harley Siezar" };

export default function ResumePage() {
  return (
    <main className="flex h-dvh flex-col">
      <ResumePreview />
      <div className="shrink-0 p-3 pb-[max(12px,env(safe-area-inset-bottom))] md:pointer-fine:hidden">
        <a
          href="/resume/download"
          download
          className="mx-auto flex min-h-12 max-w-sm items-center justify-center gap-2 rounded-lg bg-(--color-text-primary) text-sm font-medium text-white"
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
          </svg>
          Download PDF
        </a>
      </div>
    </main>
  );
}
