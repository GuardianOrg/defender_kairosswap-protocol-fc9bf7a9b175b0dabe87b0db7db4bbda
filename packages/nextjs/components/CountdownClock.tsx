"use client";

import React from "react";
import { useCountdown } from "~~/hooks/useCountdown";

interface CountdownClockProps {
  endDate: Date;
  className?: string;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const CountdownUnit = ({ value, label }: { value: number; label: string }) => {
  return (
    <div className="flex flex-col items-center mx-1">
      <div className="relative">
        <div className="bg-base-200 rounded-lg px-2 py-1 min-w-[2.5rem] text-center font-mono text-lg font-bold text-primary">
          {value.toString().padStart(2, "0")}
        </div>
        {/* Animated pulse effect */}
        <div className="absolute inset-0 bg-primary opacity-20 rounded-lg animate-pulse"></div>
      </div>
      {/* <span className="text-xs text-base-content/70 mt-1 font-medium">{label}</span>/ */}
    </div>
  );
};

export const CountdownClock: React.FC<CountdownClockProps> = ({ endDate, className = "" }) => {
  const { days, hours, minutes, seconds } = useCountdown(endDate);

  // Check if countdown has ended
  const hasEnded = days === 0 && hours === 0 && minutes === 0 && seconds === 0;

  if (hasEnded) {
    return (
      <div className={`flex items-center justify-center ${className}`}>
        <span className="text-lg font-bold text-error animate-bounce">⌛</span>
      </div>
    );
  }

  return (
    <div className={`flex items-center justify-center space-x-2 ${className}`}>
      <CountdownUnit value={days} label="Days" />
      <span className="text-primary font-bold text-lg">:</span>
      <CountdownUnit value={hours} label="Hours" />
      <span className="text-primary font-bold text-lg">:</span>
      <CountdownUnit value={minutes} label="Min" />
      <span className="text-primary font-bold text-lg">:</span>
      <CountdownUnit value={seconds} label="Sec" />
    </div>
  );
};

// Function to be used directly in components (for backward compatibility)
export const countdownClock = (endDate: Date): React.ReactElement => {
  return <CountdownClock endDate={endDate} />;
};
