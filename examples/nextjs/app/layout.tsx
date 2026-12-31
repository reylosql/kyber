import type { Metadata } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import "./globals.css";

// Archivo's capitals sit about a pixel high in their line at 14px. The overrides move them down, so a
// label is centered in its button without a nudge on every button.
const archivo = localFont({
  src: "./fonts/archivo-latin.woff2",
  variable: "--font-archivo",
  weight: "100 900",
  declarations: [
    { prop: "font-stretch", value: "62% 125%" },
    { prop: "ascent-override", value: "93.6%" },
    { prop: "descent-override", value: "15.2%" },
  ],
});

export const metadata: Metadata = {
  title: "Callsheet",
  description: "A film crew's day board, live from Postgres.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} antialiased`}>
      <body>{children}</body>
    </html>
  );
}
