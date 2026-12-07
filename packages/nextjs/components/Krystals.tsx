import { useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { KlaimModal } from "~~/components/KlaimModal";
import { useKrystalsData } from "~~/hooks/useKrystalsData";

type KrystalsProps = {
  fixedChainId?: number;
  contractName?: string; // defaults to deployed name
};

const Krystals = ({ contractName = "KairosTimeKrystals" }: KrystalsProps) => {
  const { address } = useAccount();

  const {
    formattedCurrent: display,
    hasKlaimable,
    currentNumeric,
    klaimableNumeric,
    claim,
    refetchClaim,
  } = useKrystalsData({ address: address as `0x${string}` | undefined, contractName });

  const [isModalOpen, setIsModalOpen] = useState(false);

  // Auto-open modal when klaimable amount is loaded and greater than 0
  useEffect(() => {
    if (klaimableNumeric > 0) {
      setIsModalOpen(true);
    }
  }, [klaimableNumeric]);

  const formatCompact = (num: number) =>
    new Intl.NumberFormat(undefined, {
      notation: "compact",
      compactDisplay: "short",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(num);

  // no JS animation; simple CSS bounce+fade on the sum

  return (
    <>
      <button
        type="button"
        onClick={() => setIsModalOpen(true)}
        className="btn btn-secondary [--btn-min-height:2.5rem] h-10 min-h-10 px-4 gap-2 mr-2 hover:!bg-secondary hover:!border-secondary hover:!bg-opacity-100"
        title="View Gem"
      >
        <span
          className={`relative inline-flex h-6 w-6 items-center justify-center ${hasKlaimable ? "krystal-alert" : ""}`}
        >
          <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg" className="h-6 w-6">
            <defs>
              {/* Gradients for the crystal */}
              <radialGradient id="crystalGradient" cx="0.3" cy="0.3" r="0.8">
                <stop offset="0%" stopColor="#e0fffc" stopOpacity="1" />
                <stop offset="40%" stopColor="#80fff2" stopOpacity="0.9" />
                <stop offset="70%" stopColor="#00ffc8" stopOpacity="0.8" />
                <stop offset="100%" stopColor="#00a892" stopOpacity="0.9" />
              </radialGradient>

              {/* Glow effect */}
              <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
                <feGaussianBlur stdDeviation="3" result="coloredBlur" />
                <feMerge>
                  <feMergeNode in="coloredBlur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>

              {/* Outer glow */}
              <filter id="outerGlow" x="-100%" y="-100%" width="300%" height="300%">
                <feGaussianBlur stdDeviation="8" result="coloredBlur" />
                <feMerge>
                  <feMergeNode in="coloredBlur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>

              {/* Sparkle animation */}
              <animate id="sparkleAnim" attributeName="opacity" values="0.3;1;0.3" dur="2s" repeatCount="indefinite" />
            </defs>

            {/* Outer glow circle */}
            <circle cx="100" cy="100" r="80" fill="#00ffc8" opacity="0.2" filter="url(#outerGlow)">
              <animate attributeName="r" values="75;85;75" dur="3s" repeatCount="indefinite" />
              <animate attributeName="opacity" values="0.15;0.25;0.15" dur="3s" repeatCount="indefinite" />
            </circle>

            {/* Crystal body (rupee-like shape) */}
            <path
              d="M 100 40 
           L 130 70
           L 130 120
           L 100 160
           L 70 120
           L 70 70
           Z"
              fill="url(#crystalGradient)"
              stroke="#00d4ff"
              strokeWidth="2"
              filter="url(#glow)"
            />

            {/* Top facet */}
            <path d="M 100 40 L 115 55 L 100 65 L 85 55 Z" fill="#f0f9ff" opacity="0.8" />

            {/* Left facet highlight */}
            <path d="M 70 70 L 85 55 L 85 110 L 75 115 Z" fill="#80fff2" opacity="0.6" />

            {/* Right facet shadow */}
            <path d="M 130 70 L 115 85 L 115 125 L 125 120 Z" fill="#00a892" opacity="0.3" />

            {/* Central highlight */}
            <ellipse cx="95" cy="90" rx="8" ry="15" fill="#ffffff" opacity="0.7" transform="rotate(-15 95 90)" />

            {/* Sparkles around the crystal */}
            <g opacity="0.8">
              {/* Sparkle 1 */}
              <g transform="translate(60, 60)">
                <path d="M 0 -8 L 2 -2 L 8 0 L 2 2 L 0 8 L -2 2 L -8 0 L -2 -2 Z" fill="#ffffff">
                  <animateTransform
                    attributeName="transform"
                    type="rotate"
                    values="0;360"
                    dur="4s"
                    repeatCount="indefinite"
                  />
                  <animate attributeName="opacity" values="0.5;1;0.5" dur="2s" repeatCount="indefinite" />
                </path>
              </g>

              {/* Sparkle 2 */}
              <g transform="translate(140, 80)">
                <path d="M 0 -6 L 1.5 -1.5 L 6 0 L 1.5 1.5 L 0 6 L -1.5 1.5 L -6 0 L -1.5 -1.5 Z" fill="#00ffc8">
                  <animateTransform
                    attributeName="transform"
                    type="rotate"
                    values="360;0"
                    dur="3s"
                    repeatCount="indefinite"
                  />
                  <animate attributeName="opacity" values="0.3;0.9;0.3" dur="2.5s" repeatCount="indefinite" />
                </path>
              </g>

              {/* Sparkle 3 */}
              <g transform="translate(75, 140)">
                <path d="M 0 -4 L 1 -1 L 4 0 L 1 1 L 0 4 L -1 1 L -4 0 L -1 -1 Z" fill="#00d4ff">
                  <animateTransform
                    attributeName="transform"
                    type="rotate"
                    values="0;360"
                    dur="5s"
                    repeatCount="indefinite"
                  />
                  <animate attributeName="opacity" values="0.4;1;0.4" dur="1.8s" repeatCount="indefinite" />
                </path>
              </g>

              {/* Sparkle 4 */}
              <g transform="translate(125, 140)">
                <path d="M 0 -5 L 1.2 -1.2 L 5 0 L 1.2 1.2 L 0 5 L -1.2 1.2 L -5 0 L -1.2 -1.2 Z" fill="#ffffff">
                  <animateTransform
                    attributeName="transform"
                    type="rotate"
                    values="180;540"
                    dur="3.5s"
                    repeatCount="indefinite"
                  />
                  <animate attributeName="opacity" values="0.2;0.8;0.2" dur="2.2s" repeatCount="indefinite" />
                </path>
              </g>
            </g>

            {/* Gentle pulsing animation for the whole crystal */}
            <animateTransform
              attributeName="transform"
              type="scale"
              values="1;1.05;1"
              dur="4s"
              repeatCount="indefinite"
            />
          </svg>
        </span>

        <div className="relative text-left overflow-hidden flex items-center">
          {/* spacer locks line height/width to prevent layout shift */}
          <span className="invisible text-base font-semibold tabular-nums leading-tight">
            {address ? (hasKlaimable ? formatCompact(currentNumeric + klaimableNumeric) : display) : "?"}
          </span>
          {/* static baseline underneath (non-animated) */}
          <span className="absolute left-0 top-1/2 -translate-y-1/2 text-base font-semibold tabular-nums leading-tight z-0">
            {address ? (hasKlaimable ? formatCompact(currentNumeric + klaimableNumeric) : display) : "?"}
          </span>
          {/* animated clone on top showing display + klaimable */}
          {hasKlaimable && address && (
            <span className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 text-base font-semibold tabular-nums leading-tight krystal-sum-anim z-10">
              {formatCompact(currentNumeric + klaimableNumeric)}
            </span>
          )}
        </div>
        <style jsx>{`
          .krystal-alert {
            animation: krystal-spin-bounce 2.4s ease-in-out infinite;
          }
          /* One fast spin → bounce up (scale 1.5) → bounce down, then hold */
          @keyframes krystal-spin-bounce {
            0% {
              transform: rotate(0deg) scale(1);
            }
            /* Fast spin in */
            15% {
              transform: rotate(360deg) scale(1);
            }
            /* Bounce up */
            30% {
              transform: rotate(360deg) scale(1.5);
            }
            /* Bounce back down */
            45% {
              transform: rotate(360deg) scale(1);
            }
            100% {
              transform: rotate(360deg) scale(1);
            }
          }

          /* Simple bounce-up and fade for display + klaimable */
          .krystal-sum-anim {
            animation: krystal-sum-bounce-fade 2.4s ease-in-out infinite;
            display: inline-block;
            transform-origin: center center;
            will-change: transform, opacity;
          }
          @keyframes krystal-sum-bounce-fade {
            0% {
              transform: scale(1);
              opacity: 1;
            }
            15% {
              opacity: 1;
            }
            30% {
              transform: scale(1.5);
              opacity: 0;
            }
            100% {
              transform: scale(1.5);
              opacity: 0;
            }
          }
        `}</style>
      </button>

      <KlaimModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        klaimableNumeric={klaimableNumeric}
        currentDisplay={display}
        totalDisplay={formatCompact(currentNumeric + klaimableNumeric)}
        account={address}
        claim={claim}
        onClaimed={refetchClaim}
      />
    </>
  );
};

export default Krystals;
