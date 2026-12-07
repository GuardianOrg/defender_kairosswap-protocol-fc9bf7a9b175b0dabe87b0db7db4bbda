import React from "react";
import Link from "next/link";

const subPages = [
  { name: "Contracts", path: "contracts" },
  { name: "LP Performance", path: "lp-performance" },
  { name: "LP Share Price", path: "lp-share-price" },
  { name: "Oracles v2", path: "oracles-v2" },
  { name: "Risk Premium", path: "risk-premium" },
  { name: "Market", path: "market" },
  { name: "Vault", path: "vault" },
  { name: "Buyer Vault", path: "buyervault" },
  { name: "Protocol Metrics", path: "protocol-metrics" },
  { name: "Activity", path: "activity" },
  { name: "Rate Order Book", path: "orderbook" }, // redirects to /orderbook
];

export default function DebugListPage() {
  return (
    <main className="p-8">
      <h1 className="text-center text-2xl mb-8">Kairos Tools</h1>
      <div className="grid grid-cols-3 gap-8">
        {subPages.map(page => (
          <Link key={page.path} href={`/tools/${page.path}`} className="no-underline">
            <div className="border border-base-300 p-8 shadow-sm bg-base-100 cursor-pointer text-center font-medium text-lg text-base-content">
              {page.name}
            </div>
          </Link>
        ))}
        <Link href="/tools/old" className="no-underline">
          <div className="border border-base-300 border-dashed p-8 shadow-sm bg-base-200 cursor-pointer text-center font-medium text-lg text-base-content/70">
            Old
          </div>
        </Link>
      </div>
    </main>
  );
}
