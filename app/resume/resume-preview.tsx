"use client";

import Image from "next/image";
import { useEffect, useState } from "react";

const resume = "/resume-2027.pdf";

export function ResumePreview() {
  const [desktop, setDesktop] = useState<boolean | null>(null);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 48rem) and (pointer: fine)");
    const update = () => setDesktop(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  if (desktop === null) {
    return (
      <div className="min-h-0 flex-1">
        <noscript><a href={resume}>Open résumé PDF</a></noscript>
      </div>
    );
  }

  if (desktop) {
    return (
      <object
        data={`${resume}#navpanes=0`}
        type="application/pdf"
        aria-label="Harley Siezar’s résumé"
        className="min-h-0 w-full flex-1"
      >
        <a href={resume} className="block p-6 underline">
          Open résumé PDF
        </a>
      </object>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-(--color-surface-muted)">
      <a href={resume} className="my-auto block w-full shrink-0">
        <Image
          src="/resume/preview.png"
          alt="Open Harley Siezar’s résumé as a PDF"
          width={1836}
          height={2376}
          unoptimized
          loading="eager"
          className="h-auto w-full"
        />
      </a>
    </div>
  );
}
