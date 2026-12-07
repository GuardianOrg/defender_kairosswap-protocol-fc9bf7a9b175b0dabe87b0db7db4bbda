import type { Metadata } from "next";
import { isHexId, toJsonLdString } from "~~/utils/jsonLd";
import { baseUrl, defaultOgImagePath, defaultOgVideo } from "~~/utils/scaffold-eth/getMetadata";

export async function generateMetadata({ params }: { params: Promise<{ marketId: string }> }): Promise<Metadata> {
  const { marketId } = await params;
  const shortId = marketId.slice(0, 8);

  return {
    title: `Market ${shortId}`,
    description: `Trade interest rate swaps on KairosSwap market ${shortId}. View live rates, rate charts, available liquidity, and open positions on Ethereum.`,
    openGraph: {
      title: `Interest Rate Swap Market ${shortId} | KairosSwap`,
      description: `Trade interest rate swaps on KairosSwap market ${shortId}. View live fixed and floating rates, rate history charts, and available liquidity.`,
      url: `${baseUrl}/market/${marketId}`,
      siteName: "KairosSwap",
      type: "website",
      images: [{ url: `${baseUrl}${defaultOgImagePath}` }],
      videos: [defaultOgVideo],
    },
    twitter: {
      card: "summary_large_image",
      title: `IRS Market ${shortId} | KairosSwap`,
      description: `Trade interest rate swaps on market ${shortId}. Live rates and liquidity on Ethereum.`,
      images: [`${baseUrl}${defaultOgImagePath}`],
    },
  };
}

const MarketDetailLayout = async ({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ marketId: string }>;
}) => {
  const { marketId } = await params;
  // Route input: only emit structured data for well-formed hex market ids.
  if (!isHexId(marketId)) {
    return children;
  }
  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Markets", item: `${baseUrl}/markets` },
      {
        "@type": "ListItem",
        position: 2,
        name: `Market ${marketId.slice(0, 8)}`,
        item: `${baseUrl}/market/${marketId}`,
      },
    ],
  };
  return (
    <>
      <script type="application/ld+json">{toJsonLdString(breadcrumbJsonLd)}</script>
      {children}
    </>
  );
};

export default MarketDetailLayout;
