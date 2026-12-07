import { DM_Sans, Instrument_Serif, Space_Mono } from "next/font/google";
import "@rainbow-me/rainbowkit/styles.css";
import type { Viewport } from "next";
// Formo analytics disabled — see components/AnalyticsProvider.tsx
// import AnalyticsProvider from "~~/components/AnalyticsProvider";
import { ScaffoldEthAppWithProviders } from "~~/components/ScaffoldEthAppWithProviders";
import { ServiceWorkerRegistrar } from "~~/components/ServiceWorkerRegistrar";
import { ThemeProvider } from "~~/components/ThemeProvider";
import { TokenSymbolProvider } from "~~/components/TokenSymbolProvider";
import { GeolocationProvider } from "~~/contexts/GeolocationContext";
import { OracleDescriptionsProvider } from "~~/contexts/OracleDescriptionsContext";
import "~~/styles/globals.aurora.css";
import "~~/styles/globals.css";
import "~~/styles/globals.landing.css";
import { toJsonLdString } from "~~/utils/jsonLd";
import { baseUrl, getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({ title: "Kαιrός", description: "Interest Rate Swap Markets" });

export const viewport: Viewport = {
  // Draw edge to edge (under the notch / home indicator); layout pads with env(safe-area-inset-*).
  // Required for the installed app's translucent status bar.
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F7F7FA" },
    { media: "(prefers-color-scheme: dark)", color: "#08090E" },
  ],
};

const dmSans = DM_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-dm-sans",
  display: "swap",
});

const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  style: ["normal", "italic"],
  variable: "--font-instrument-serif",
  display: "swap",
});

const spaceMono = Space_Mono({
  subsets: ["latin"],
  weight: ["400", "700"],
  variable: "--font-space-mono",
  display: "swap",
});

const ScaffoldEthApp = ({ children }: { children: React.ReactNode }) => {
  return (
    // Aurora is the only active style theme. To revive multi-theme switching, see styles/theme.ts.
    <html
      suppressHydrationWarning
      data-style-theme="aurora"
      className={`${dmSans.variable} ${instrumentSerif.variable} ${spaceMono.variable}`}
    >
      <head>
        {/* Not via Metadata `manifest`: a manifest is fetched without credentials unless this attribute
            is set, which turns Amplify password protection into an endless login-prompt loop. */}
        <link rel="manifest" href="/manifest.json" crossOrigin="use-credentials" />
        <script type="application/ld+json">
          {toJsonLdString({
            "@context": "https://schema.org",
            "@type": "WebApplication",
            name: "KairosSwap",
            url: baseUrl,
            description:
              "DeFi protocol for onchain interest rate swaps on Ethereum. Get a fixed-rate loan on Aave, find yields above your fixed borrowing cost, or call where DeFi rates go next.",
            applicationCategory: "FinanceApplication",
            operatingSystem: "Web",
            offers: {
              "@type": "Offer",
              category: "DeFi Protocol",
            },
            provider: {
              "@type": "Organization",
              name: "KairosSwap",
              url: baseUrl,
            },
          })}
        </script>
        <script type="application/ld+json">
          {toJsonLdString({
            "@context": "https://schema.org",
            "@type": "Organization",
            name: "Kairos Labs, Inc.",
            alternateName: "KairosSwap",
            url: baseUrl,
            logo: `${baseUrl}/logo.svg`,
            sameAs: [
              "https://x.com/kairosswap",
              "https://t.me/+IM8fDT0MJBBlNzUx",
              "https://www.linkedin.com/company/kairosswap",
            ],
          })}
        </script>
      </head>
      <body>
        {/* Formo analytics disabled — restore by re-wrapping in <AnalyticsProvider writeKey={...}> */}
        <ThemeProvider enableSystem>
          <GeolocationProvider>
            <OracleDescriptionsProvider>
              <TokenSymbolProvider>
                <ScaffoldEthAppWithProviders>{children}</ScaffoldEthAppWithProviders>
              </TokenSymbolProvider>
            </OracleDescriptionsProvider>
          </GeolocationProvider>
        </ThemeProvider>
        <ServiceWorkerRegistrar />
      </body>
    </html>
  );
};

export default ScaffoldEthApp;
