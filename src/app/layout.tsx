import type { Metadata } from "next";
import SiteHeader from "@/components/SiteHeader";
import SiteFooter from "@/components/SiteFooter";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "BookMyVenue — book community spaces by the slot",
    template: "%s · BookMyVenue",
  },
  description:
    "A free, open marketplace for banquet halls, rooftops, cafés, studios and community spaces. Transparent prices, real availability, booking in a few clicks.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <SiteHeader />
        <main>{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}
