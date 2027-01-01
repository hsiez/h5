import { withWorkflow } from "workflow/next";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  serverExternalPackages: ["pdfjs-dist", "@napi-rs/canvas"],
  async rewrites() {
    return [{ source: "/resume/download", destination: "/resume-2027.pdf" }];
  },
  async headers() {
    return [
      {
        source: "/resume/download",
        headers: [
          {
            key: "Content-Disposition",
            value: 'attachment; filename="Harley_Siezar_Resume_2027.pdf"',
          },
        ],
      },
      {
        source: "/resume-2027.pdf",
        headers: [
          {
            key: "Content-Disposition",
            value: 'inline; filename="Harley_Siezar_Resume_2027.pdf"',
          },
        ],
      },
    ];
  },
  images: {
    localPatterns: [
      // The media route validates catalog pathnames before reading private Blob.
      { pathname: '/api/catalog/media' },
      { pathname: '/**', search: '' },
    ],
  },
  experimental: { viewTransition: true },
  // Allow this Mac's LAN address to serve dev assets to an iPhone on the same Wi-Fi.
  allowedDevOrigins: ["10.0.125.216", "192.168.0.72"],
};

export default withWorkflow(nextConfig);
