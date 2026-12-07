"use client";

/**
 * One-shot animated success check (ping + drawn circle + drawn tick). Shared by the
 * transaction-success modals so they read as one product. The animation replays each time
 * the component mounts, so render it only while the parent modal is open. `className` sets the
 * size and spacing (default `mb-4 h-24 w-24`); the ring and tick scale with it.
 */
export const SuccessCheck = ({ className = "mb-4 h-24 w-24" }: { className?: string }) => (
  <div className={`sc-wrap relative mx-auto flex items-center justify-center ${className}`}>
    <span className="absolute inline-flex h-5/6 w-5/6 rounded-full bg-success/20 sc-ping" />
    <svg viewBox="0 0 52 52" className="relative h-full w-full text-success">
      <circle className="sc-circle" cx="26" cy="26" r="24" fill="none" stroke="currentColor" strokeWidth="2" />
      <path
        className="sc-check"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M14 27 l8 8 l16 -16"
      />
    </svg>

    <style jsx>{`
      .sc-wrap {
        animation: sc-pop 0.4s ease-out both;
      }
      .sc-ping {
        animation: sc-ping 1s cubic-bezier(0, 0, 0.2, 1) 0.3s;
      }
      .sc-circle {
        stroke-dasharray: 151;
        stroke-dashoffset: 151;
        animation: sc-draw 0.6s ease-out forwards;
      }
      .sc-check {
        stroke-dasharray: 40;
        stroke-dashoffset: 40;
        animation: sc-draw 0.35s ease-out 0.5s forwards;
      }
      @keyframes sc-draw {
        to {
          stroke-dashoffset: 0;
        }
      }
      @keyframes sc-pop {
        0% {
          transform: scale(0.7);
          opacity: 0;
        }
        60% {
          transform: scale(1.05);
        }
        100% {
          transform: scale(1);
          opacity: 1;
        }
      }
      @keyframes sc-ping {
        0% {
          transform: scale(0.8);
          opacity: 0.6;
        }
        100% {
          transform: scale(1.8);
          opacity: 0;
        }
      }
      /* Reduced motion: show the finished check straight away, no pop, draw or ping. */
      @media (prefers-reduced-motion: reduce) {
        .sc-wrap,
        .sc-circle,
        .sc-check {
          animation: none;
          stroke-dashoffset: 0;
        }
        .sc-ping {
          display: none;
        }
      }
    `}</style>
  </div>
);

export default SuccessCheck;
