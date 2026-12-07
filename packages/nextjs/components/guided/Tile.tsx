import type { ReactNode } from "react";
import { CheckCircleIcon } from "@heroicons/react/24/solid";

/**
 * A large selectable answer. Selection is a ring, not a fill, so the content stays readable. The theme's `.card`
 * rules outrank plain utilities, hence the important modifiers on the selected border and ring.
 *
 * Optional extras for `/get-started`, each off by default so `/borrow`'s markup is unchanged:
 * @param check  Also mark the selected tile with a check in its top-right corner (decorative: `aria-checked`
 *               carries the state). Leave room with `pr-*` if the content reaches that corner.
 * @param badge  A slot under the content for a status pill, e.g. `<span className="badge …">No early exit</span>`.
 */
export const Tile = ({
  active,
  onClick,
  children,
  className = "",
  role = "radio",
  disabled = false,
  check = false,
  badge,
  ...aria
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
  role?: string;
  "aria-expanded"?: boolean;
  check?: boolean;
  badge?: ReactNode;
}) => (
  <button
    type="button"
    role={role}
    aria-checked={role === "radio" ? active : undefined}
    {...aria}
    disabled={disabled}
    onClick={onClick}
    className={`card bg-base-100 text-left p-4 md:p-5 border transition-[border-color,box-shadow] duration-200 cursor-pointer
      focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary
      disabled:opacity-40 disabled:cursor-not-allowed
      ${active ? "border-primary! ring-1! ring-primary" : "enabled:hover:border-base-content/30!"} ${className}`}
  >
    {children}
    {badge ? <span className="mt-2 block">{badge}</span> : null}
    {check && active && (
      <CheckCircleIcon aria-hidden="true" className="absolute top-2.5 right-2.5 h-5 w-5 text-primary" />
    )}
  </button>
);
