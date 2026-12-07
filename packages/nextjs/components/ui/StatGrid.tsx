import React from "react";

interface StatGridProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Generic stat grid container.
 * Each theme styles `.stat-grid` differently via CSS:
 * - Blueprint: 1px-gap grid with semi-transparent backdrop-blur cards
 * - Other themes: standard card grid with shadows
 */
export const StatGrid: React.FC<StatGridProps> = ({ children, className }) => {
  return (
    <div className={`stat-grid grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6 ${className ?? ""}`}>
      {children}
    </div>
  );
};

interface StatCardProps {
  id?: string;
  value: string | React.ReactNode;
  label: string | React.ReactNode;
  unit?: string;
  status?: "primary" | "success" | "error" | "warning" | "default";
  className?: string;
  children?: React.ReactNode;
}

/**
 * Generic stat card component.
 * Each theme styles `.stat-card` differently via CSS:
 * - Blueprint: spec-style with ID, large cyan value, small label, unit
 * - Other themes: DaisyUI stat card with shadows and borders
 */
export const StatCard: React.FC<StatCardProps> = ({
  id,
  value,
  label,
  unit,
  status = "primary",
  className,
  children,
}) => {
  return (
    <div className={`stat-card card ${className ?? ""}`} data-status={status}>
      <div className="card-body p-4">
        {id && <span className="stat-card__id text-xs text-base-content/25">{id}</span>}
        <span className="stat-card__value text-2xl font-bold text-primary">{value}</span>
        <span className="stat-card__label text-sm text-base-content/60">{label}</span>
        {unit && <span className="stat-card__unit text-xs text-base-content/25">{unit}</span>}
        {children}
      </div>
    </div>
  );
};
