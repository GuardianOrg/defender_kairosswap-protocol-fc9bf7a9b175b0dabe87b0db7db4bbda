/** Chart and rate-map boxes at their final size, so the page does not shift when the markets arrive. */
export const CHART_BOX = "h-[280px] sm:h-[340px]";

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export const ReferenceRatesSkeleton = () => (
  <div className="grid grid-cols-1 gap-10" aria-busy="true" aria-label="Loading rates">
    <div className="grid grid-cols-1 gap-4">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <span className="skeleton block h-11 w-full rounded-xl lg:h-8 lg:w-72" />
        <span className="skeleton block h-11 w-64 rounded-xl lg:h-8" />
      </div>
      <div className="card rate-chart-widget">
        <div className="card-body gap-4 p-4 sm:p-6">
          <span className="skeleton block h-8 w-40" />
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {range(3).map(i => (
              <span key={i} className="skeleton block h-[60px] rounded-xl" />
            ))}
          </div>
          <span className={`skeleton block w-full rounded-xl ${CHART_BOX}`} />
        </div>
      </div>
    </div>
    <div className="grid grid-cols-1 gap-4">
      <span className="skeleton block h-9 w-44" />
      <span className="skeleton block h-56 w-full rounded-2xl" />
    </div>
  </div>
);
