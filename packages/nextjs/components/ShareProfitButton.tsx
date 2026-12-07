"use client";

import React, { useRef, useState } from "react";

type ShareProfitButtonProps = {
  openPositionsPnl: bigint;
  openPositionsPnlPercent: string;
  settledPnl: bigint;
  settledPnlPercent: string;
  formatValue: (value: bigint) => string;
  krystalsEarned: number;
  formatKrystals: (value: number) => string;
};

const ShareProfitButton: React.FC<ShareProfitButtonProps> = ({
  openPositionsPnl,
  openPositionsPnlPercent,
  settledPnl,
  settledPnlPercent,
  formatValue,
  krystalsEarned,
  formatKrystals,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isGenerating, setIsGenerating] = useState(false);

  const generateImage = async () => {
    setIsGenerating(true);
    try {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // Set canvas size
      const width = 800;
      const height = 500;
      canvas.width = width;
      canvas.height = height;

      // Meme image in lower right quadrant
      const memeImg = new window.Image();
      const memePositive = "https://kairosswap.com/logo.svg";
      const memeNegative = "https://kairosswap.com/logo.svg";
      memeImg.crossOrigin = "anonymous";
      memeImg.src = openPositionsPnl >= 0n ? memePositive : memeNegative;
      memeImg.onload = function () {
        // Draw everything after meme loads
        // Background gradient
        const gradient = ctx.createLinearGradient(0, 0, 0, height);
        gradient.addColorStop(0, "#1a1a2e");
        gradient.addColorStop(1, "#16213e");
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);

        // Title
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 40px system-ui";
        ctx.fillText("Kairos Swap Portfolio", 50, 70);

        // Open Positions P&L (Top Left)
        const openIsPositive = openPositionsPnl >= 0n;
        ctx.fillStyle = "#a0a0a0";
        ctx.font = "20px system-ui";
        ctx.fillText("Open Positions P&L", 50, 150);
        ctx.fillStyle = openIsPositive ? "#10b981" : "#ef4444";
        ctx.font = "bold 40px system-ui";
        ctx.fillText(formatValue(openPositionsPnl), 50, 195);
        ctx.fillStyle = "#808080";
        ctx.font = "24px system-ui";
        ctx.fillText(`(${openPositionsPnlPercent})`, 50, 225);

        // Settled P&L (Top Right)
        const settledIsPositive = settledPnl >= 0n;
        ctx.fillStyle = "#a0a0a0";
        ctx.font = "20px system-ui";
        ctx.fillText("Settled P&L", 450, 150);
        ctx.fillStyle = settledIsPositive ? "#10b981" : "#ef4444";
        ctx.font = "bold 40px system-ui";
        ctx.fillText(formatValue(settledPnl), 450, 195);
        ctx.fillStyle = "#808080";
        ctx.font = "24px system-ui";
        ctx.fillText(`(${settledPnlPercent})`, 450, 225);

        // Krystals Earned (Bottom Left)
        ctx.fillStyle = "#a0a0a0";
        ctx.font = "20px system-ui";
        ctx.fillText("Krystals Earned", 50, 320);
        ctx.fillStyle = "#fbbf24";
        ctx.font = "bold 40px system-ui";
        ctx.fillText(formatKrystals(krystalsEarned), 50, 365);

        // Meme image (Bottom Right)
        ctx.drawImage(memeImg, 500, 300, 250, 180);

        // Footer
        ctx.fillStyle = "#ffffff";
        ctx.font = "18px system-ui";
        ctx.fillText("kairosswap.com", 50, height - 30);

        // Continue with sharing logic
        canvas.toBlob(async blob => {
          if (!blob) return;
          const file = new File([blob], `kairosswap-pnl-${Date.now()}.png`, { type: "image/png" });
          const twitterText = `Just checked my @KairosSwap portfolio!\n\nOpen P&L: ${formatValue(openPositionsPnl)} (${openPositionsPnlPercent})\nSettled P&L: ${formatValue(settledPnl)} (${settledPnlPercent})\nKrystals Earned: ${formatKrystals(krystalsEarned)}\n\nTrade interest rate swaps at kairosswap.com`;
          if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
            try {
              await navigator.share({ text: twitterText, files: [file] });
            } catch (err) {
              if ((err as Error).name !== "AbortError") {
                console.error("Share failed:", err);
              }
            }
          } else {
            try {
              await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
              const twitterUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(twitterText)}`;
              window.open(twitterUrl, "_blank", "width=550,height=420");
              alert("Image copied to clipboard! Paste it in X with Cmd+V or Ctrl+V");
            } catch (clipErr) {
              console.error("Clipboard failed:", clipErr);
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `kairosswap-pnl-${Date.now()}.png`;
              a.click();
              URL.revokeObjectURL(url);
              const twitterUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(twitterText)}`;
              window.open(twitterUrl, "_blank", "width=550,height=420");
            }
          }
        });
      };
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <>
      <button className="btn btn-primary btn-sm gap-2" onClick={generateImage} disabled={isGenerating}>
        <svg
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
          strokeWidth={1.5}
          stroke="currentColor"
          className="w-4 h-4"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M7.217 10.907a2.25 2.25 0 100 2.186m0-2.186c.18.324.283.696.283 1.093s-.103.77-.283 1.093m0-2.186l9.566-5.314m-9.566 7.5l9.566 5.314m0 0a2.25 2.25 0 103.935 2.186 2.25 2.25 0 00-3.935-2.186zm0-12.814a2.25 2.25 0 103.933-2.185 2.25 2.25 0 00-3.933 2.185z"
          />
        </svg>
        {isGenerating ? "Generating..." : "Share to X"}
      </button>
      <canvas ref={canvasRef} style={{ display: "none" }} />
    </>
  );
};

export default ShareProfitButton;
