"use client";

interface HeroCTAProps {
  primaryClassName?: string;
  secondaryClassName?: string;
  containerClassName?: string;
}

export const HeroCTA: React.FC<HeroCTAProps> = ({
  primaryClassName = "btn btn-primary btn-lg px-8",
  secondaryClassName = "btn btn-secondary btn-lg px-8",
  containerClassName = "flex flex-col sm:flex-row gap-4 justify-center items-center",
}) => {
  return (
    <div className={containerClassName}>
      <a href="#markets" className={primaryClassName}>
        Start Trading
      </a>
      <a href="https://docs.kairosswap.com" target="_blank" rel="noopener noreferrer" className={secondaryClassName}>
        Learn More
      </a>
    </div>
  );
};
