import React from "react";

interface EmptyStateProps {
  title: string;
  subtitle?: string;
  children?: React.ReactNode;
  className?: string;
}

/**
 * Generic empty state component.
 * Each theme styles `.empty-state` differently via CSS:
 * - Blueprint: dashed border, annotation-style centered text
 * - Other themes: standard centered text with subtle background
 */
export const EmptyState: React.FC<EmptyStateProps> = ({ title, subtitle, children, className }) => {
  return (
    <div className={`empty-state text-center py-12 ${className ?? ""}`}>
      <div className="empty-state__title text-2xl font-semibold mb-2">{title}</div>
      {subtitle && <p className="empty-state__subtitle text-base-content/60">{subtitle}</p>}
      {children && <div className="mt-4">{children}</div>}
    </div>
  );
};
