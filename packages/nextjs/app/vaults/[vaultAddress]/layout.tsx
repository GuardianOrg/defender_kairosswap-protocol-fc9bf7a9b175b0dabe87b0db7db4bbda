import type { Metadata } from "next";
import { isHexId, toJsonLdString } from "~~/utils/jsonLd";
import { baseUrl, defaultOgImagePath, defaultOgVideo } from "~~/utils/scaffold-eth/getMetadata";

export async function generateMetadata({ params }: { params: Promise<{ vaultAddress: string }> }): Promise<Metadata> {
  const { vaultAddress } = await params;
  const shortAddr = `${vaultAddress.slice(0, 6)}...${vaultAddress.slice(-4)}`;

  return {
    title: `Vault ${shortAddr}`,
    description: `Deposit into KairosSwap LP vault ${shortAddr} to earn yield from interest rate swap markets on Base. View allocation, performance, and TVL.`,
    openGraph: {
      title: `LP Vault ${shortAddr} | KairosSwap`,
      description: `Earn yield by providing liquidity to KairosSwap interest rate swap markets through vault ${shortAddr}.`,
      url: `${baseUrl}/vaults/${vaultAddress}`,
      siteName: "KairosSwap",
      type: "website",
      images: [{ url: `${baseUrl}${defaultOgImagePath}` }],
      videos: [defaultOgVideo],
    },
    twitter: {
      card: "summary_large_image",
      title: `LP Vault ${shortAddr} | KairosSwap`,
      description: `Earn yield from KairosSwap interest rate swap markets. Vault ${shortAddr} on Base.`,
      images: [`${baseUrl}${defaultOgImagePath}`],
    },
  };
}

const VaultDetailLayout = async ({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ vaultAddress: string }>;
}) => {
  const { vaultAddress } = await params;
  // Route input: only emit structured data for well-formed hex addresses.
  if (!isHexId(vaultAddress)) {
    return <>{children}</>;
  }
  const shortAddr = `${vaultAddress.slice(0, 6)}...${vaultAddress.slice(-4)}`;
  const breadcrumbJsonLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Vaults", item: `${baseUrl}/vaults` },
      { "@type": "ListItem", position: 2, name: `Vault ${shortAddr}`, item: `${baseUrl}/vaults/${vaultAddress}` },
    ],
  };
  return (
    <>
      <script type="application/ld+json">{toJsonLdString(breadcrumbJsonLd)}</script>
      {children}
    </>
  );
};

export default VaultDetailLayout;
