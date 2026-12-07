"use client";

import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { BottomSheet } from "~~/components/ui/BottomSheet";

interface ModalProps {
  children: React.ReactNode;
  isOpen: boolean;
  onClose: () => void;
  /** A heading: text, or a line of its own (a market's logo, name and a chip) that names the dialog. */
  title?: React.ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  // When false, the modal cannot be closed by clicking outside, pressing Escape,
  // or clicking the X button. The caller becomes responsible for re-enabling
  // dismissal (e.g. after a required acknowledgement).
  dismissible?: boolean;
  /**
   * Action buttons. Below lg they are pinned in the sheet's footer above the home indicator, so the
   * primary action stays reachable however long the content is; from lg up they follow the content.
   */
  footer?: React.ReactNode;
  /**
   * Below lg: "auto" sizes the sheet to its content; "full" takes the whole screen below the status bar; "adaptive"
   * takes it on phones under 680px tall and sizes to the content on taller ones.
   */
  sheetSize?: "auto" | "full" | "adaptive";
}

/** Number of mounted Modal instances currently open (module-wide, see the scroll-lock effect). */
let openModalCount = 0;

// Subscribers to openModalCount. Lets non-modal overlays that must yield to a required modal
// (the onboarding tour) react to one opening — including one that opens on its own mid-session,
// like Terms on a wallet reconnect.
const openModalListeners = new Set<() => void>();
const notifyOpenModalListeners = () => openModalListeners.forEach(listener => listener());
const subscribeOpenModalCount = (listener: () => void) => {
  openModalListeners.add(listener);
  return () => {
    openModalListeners.delete(listener);
  };
};
const getOpenModalCount = () => openModalCount;
const getServerOpenModalCount = () => 0;

/** Live count of open Modal instances; > 0 means a modal is showing. 0 during SSR. */
export const useOpenModalCount = (): number =>
  useSyncExternalStore(subscribeOpenModalCount, getOpenModalCount, getServerOpenModalCount);

// Presentation switches at Tailwind's lg breakpoint: a bottom sheet below it, the centred dialog from it up.
const DESKTOP_QUERY = "(min-width: 1024px)";
const subscribeDesktop = (listener: () => void) => {
  const mql = window.matchMedia(DESKTOP_QUERY);
  mql.addEventListener("change", listener);
  return () => mql.removeEventListener("change", listener);
};
const getDesktop = () => window.matchMedia(DESKTOP_QUERY).matches;
// The server renders the dialog markup, as it always has; phones switch to the sheet on hydration.
const getServerDesktop = () => true;

const Modal: React.FC<ModalProps> = ({
  children,
  isOpen,
  onClose,
  title,
  size = "md",
  dismissible = true,
  footer,
  sheetSize = "auto",
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const isDesktop = useSyncExternalStore(subscribeDesktop, getDesktop, getServerDesktop);

  // Handle click outside to close
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;

      // Check if click is on a toast notification by walking up the DOM tree
      let element: HTMLElement | null = target;
      let isToastClick = false;

      while (element && element !== document.body) {
        // Check for our custom toast notification marker
        if (element.getAttribute("data-toast-notification") === "true") {
          isToastClick = true;
          break;
        }
        element = element.parentElement;
      }

      // Only close if clicking outside modal AND not on a toast
      if (modalRef.current && !modalRef.current.contains(target) && !isToastClick) {
        if (dismissible) onClose();
      }
    };

    // Below lg the BottomSheet owns backdrop taps and Escape.
    if (isOpen && isDesktop) {
      document.addEventListener("mousedown", handleClickOutside);
    }

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen, isDesktop, onClose, dismissible]);

  // Handle escape key to close
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dismissible) {
        onClose();
      }
    };

    if (isOpen && isDesktop) {
      document.addEventListener("keydown", handleEscape);
    }

    return () => {
      document.removeEventListener("keydown", handleEscape);
    };
  }, [isOpen, isDesktop, onClose, dismissible]);

  // Prevent body scroll while any modal is open. Reference-counted across instances: two
  // modals can be open at once (e.g. Terms stacked above Unknown Market on the market
  // page), and closing one must not re-enable scrolling behind the one still showing.
  useEffect(() => {
    if (!isOpen) return;
    openModalCount += 1;
    document.body.style.overflow = "hidden";
    notifyOpenModalListeners();

    return () => {
      openModalCount -= 1;
      // Re-assert the lock while another modal is still open: a closing BottomSheet (its cleanup runs before this
      // one, as a child's does) restores the overflow from before the first sheet opened once no sheet is left.
      document.body.style.overflow = openModalCount === 0 ? "unset" : "hidden";
      notifyOpenModalListeners();
    };
  }, [isOpen]);

  if (!isDesktop) {
    // Stays mounted while closed so the sheet can animate out; it renders nothing once hidden.
    return (
      <BottomSheet
        open={isOpen}
        onClose={onClose}
        title={title}
        ariaLabel={title ? undefined : "Dialog"}
        dismissible={dismissible}
        footer={footer}
        size={sheetSize}
        contentClassName={title ? "" : "pt-2"}
      >
        {children}
      </BottomSheet>
    );
  }

  if (!isOpen) return null;

  const sizeClasses = {
    sm: "max-w-sm",
    md: "max-w-md sm:max-w-md",
    lg: "max-w-2xl",
    xl: "max-w-4xl",
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[9999] sm:p-4">
      <div
        ref={modalRef}
        className={`bg-base-100 p-4 sm:p-6 sm:rounded-lg shadow-2xl w-full h-full sm:h-auto sm:max-h-[calc(100vh-2rem)] overflow-y-auto overflow-x-hidden ${sizeClasses[size]} relative z-[10000]`}
      >
        {/* Close Button */}
        {dismissible && (
          <button
            onClick={onClose}
            className="absolute top-3 right-3 sm:top-4 sm:right-4 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors p-1 touch-manipulation"
            aria-label="Close modal"
          >
            <svg
              className="w-6 h-6"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}

        {/* Title */}
        {title && <h3 className="text-lg font-semibold mb-4 pr-8">{title}</h3>}

        {/* Content */}
        <div className={title ? "" : "pt-2"}>
          {children}
          {footer && <div className="mt-4">{footer}</div>}
        </div>
      </div>
    </div>
  );
};

export default Modal;
