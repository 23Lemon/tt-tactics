import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "柠的套路",
  applicationName: "柠的套路",
  description: "发球、接发、第三板与第四板的可视化套路分析。",
  icons: {
    icon: [
      { url: "/icon-v4.svg", type: "image/svg+xml" },
      { url: "/icon-192-v4.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon-180-v4.png", sizes: "180x180", type: "image/png" },
    ],
  },
  appleWebApp: {
    title: "柠的套路",
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
