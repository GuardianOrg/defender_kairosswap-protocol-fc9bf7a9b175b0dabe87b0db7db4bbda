import { ComponentType, ReactNode, SVGProps } from "react";
import Link from "next/link";

/**
 * iOS action-sheet building blocks for the header wallet menus below lg, styled like the tab bar's
 * More sheet: grouped inset rows, 52px tall, icon tile, press highlight.
 */

export const ActionSheetGroup = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <ul className={`overflow-hidden rounded-2xl bg-base-content/[0.06] ${className}`}>{children}</ul>
);

type ActionSheetRowProps = {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  children: ReactNode;
  /** "destructive" renders the row in the error colour (e.g. Disconnect). */
  tone?: "default" | "destructive";
  /** Trailing accessory (chevron, external-link glyph, status). */
  trailing?: ReactNode;
  onClick?: () => void;
  /** Renders the row as a link; external links open in a new tab. */
  href?: string;
  external?: boolean;
};

export const ActionSheetRow = ({
  icon: Icon,
  children,
  tone = "default",
  trailing,
  onClick,
  href,
  external = false,
}: ActionSheetRowProps) => {
  const destructive = tone === "destructive";
  const className = `list-row-press flex min-h-[52px] w-full items-center gap-3 px-4 text-left text-[17px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary ${
    destructive ? "text-error" : ""
  }`;
  const content = (
    <>
      <span
        className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${
          destructive ? "bg-error/10 text-error" : "bg-primary/10 text-primary"
        }`}
      >
        <Icon className="h-5 w-5" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">{children}</span>
      {trailing}
    </>
  );

  return (
    <li className="border-b border-base-content/5 last:border-b-0">
      {href ? (
        external ? (
          <a href={href} target="_blank" rel="noopener noreferrer" onClick={onClick} className={className}>
            {content}
          </a>
        ) : (
          <Link href={href} onClick={onClick} className={className}>
            {content}
          </Link>
        )
      ) : (
        <button type="button" onClick={onClick} className={className}>
          {content}
        </button>
      )}
    </li>
  );
};
