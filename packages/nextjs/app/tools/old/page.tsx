import React from "react";
import Link from "next/link";

const oldPages = [
  { name: "Key Metrics", path: "key-metrics" },
  { name: "Oracle", path: "oracle" },
  { name: "Swap", path: "swap" },
  { name: "P&L Calculator", path: "pnl-calculator" },
  { name: "Liquidation Simulator", path: "liquidation-simulator" },
  { name: "Util Fee", path: "util-fee" },
  { name: "Early Exit Simulator", path: "early-exit" },
  { name: "Early Exit Attack", path: "early-exit-attack" },
  { name: "Market Pricing", path: "market-pricing" },
];

export default function OldToolsListPage() {
  return (
    <main className="p-8">
      <div className="flex items-center justify-between mb-8">
        <Link
          href="/tools"
          className="text-sm text-base-content/70 hover:text-base-content underline underline-offset-2"
        >
          ← All Tools
        </Link>
        <h1 className="text-2xl">Old Tools</h1>
        <span />
      </div>
      <div className="grid grid-cols-3 gap-8">
        {oldPages.map(page => (
          <Link key={page.path} href={`/tools/old/${page.path}`} className="no-underline">
            <div className="border border-base-300 p-8 shadow-sm hover:shadow-lg transition-shadow bg-base-100 cursor-pointer text-center font-medium text-lg text-base-content">
              {page.name}
            </div>
          </Link>
        ))}
      </div>
    </main>
  );
}
