import React from "react";

/**
 * Layout-shaped skeleton loaders. Each mirrors the shape of the content it
 * stands in for (table, stat grid, panel) so the page doesn't reflow when
 * real data arrives. Uses the DaisyUI `.skeleton` class, themed in
 * globals.aurora.css. Presentational only.
 */

interface TableSkeletonProps {
  rows?: number;
  cols?: number;
  className?: string;
}

export const TableSkeleton: React.FC<TableSkeletonProps> = ({ rows = 8, cols = 6, className }) => {
  return (
    <div className={`card ${className ?? ""}`} aria-hidden="true">
      <div className="card-body p-0">
        <div className="overflow-x-auto">
          <table className="table w-full">
            <thead>
              <tr>
                {Array.from({ length: cols }).map((_, c) => (
                  <th key={c} className={c > 0 ? "cell-num" : undefined}>
                    <div className={`skeleton h-3 w-16 ${c > 0 ? "ml-auto" : ""}`} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: rows }).map((_, r) => (
                <tr key={r}>
                  {Array.from({ length: cols }).map((_, c) => (
                    <td key={c} className={c > 0 ? "cell-num" : undefined}>
                      <div className={`skeleton h-4 ${c === 0 ? "w-28" : "w-14 ml-auto"}`} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

interface StatGridSkeletonProps {
  tiles?: number;
  className?: string;
}

export const StatGridSkeleton: React.FC<StatGridSkeletonProps> = ({ tiles = 4, className }) => {
  return (
    <div
      className={`stat-grid grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6 ${className ?? ""}`}
      aria-hidden="true"
    >
      {Array.from({ length: tiles }).map((_, i) => (
        <div key={i} className="stat-card card">
          <div className="card-body p-4">
            <div className="skeleton h-7 w-24" />
            <div className="skeleton h-3 w-16 mt-2" />
          </div>
        </div>
      ))}
    </div>
  );
};

interface PanelSkeletonProps {
  /** Tailwind height class for the inner block, e.g. "h-64". */
  height?: string;
  className?: string;
}

export const PanelSkeleton: React.FC<PanelSkeletonProps> = ({ height = "h-64", className }) => {
  return (
    <div className={`card ${className ?? ""}`} aria-hidden="true">
      <div className="card-body">
        <div className="skeleton h-5 w-40 mb-4" />
        <div className={`skeleton w-full ${height}`} />
      </div>
    </div>
  );
};

interface CardListSkeletonProps {
  cards?: number;
  /** Tappable rows per card (one per side of a market pair). */
  rows?: number;
  className?: string;
}

/**
 * Phone/tablet stand-in for the market lists: the same card, header and 64px rows as
 * MarketListCard, so the cards land without a layout jump.
 */
export const CardListSkeleton: React.FC<CardListSkeletonProps> = ({ cards = 4, rows = 2, className }) => {
  return (
    <div
      className={`flex flex-col gap-3 md:max-lg:grid md:max-lg:grid-cols-2 md:max-lg:gap-4 ${className ?? ""}`}
      aria-hidden="true"
    >
      {Array.from({ length: cards }).map((_, i) => (
        <div key={i} className="card overflow-hidden">
          <div className="flex items-center gap-3 px-4 py-3">
            <div className="skeleton h-9 w-9 shrink-0 rounded-lg" />
            <div className="min-w-0 flex-1">
              <div className="skeleton h-[18px] w-32" />
              <div className="skeleton mt-1.5 h-4 w-44 max-w-full" />
            </div>
          </div>
          {Array.from({ length: rows }).map((_, r) => (
            <div key={r} className="flex min-h-16 items-center gap-3 border-t border-base-content/10 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="skeleton h-5 w-16 rounded-full" />
                <div className="skeleton mt-1.5 h-3.5 w-36 max-w-full" />
              </div>
              <div className="flex shrink-0 flex-col items-end">
                <div className="skeleton h-3 w-8" />
                <div className="skeleton mt-1.5 h-5 w-14" />
              </div>
              <div className="h-5 w-5 shrink-0" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
};
