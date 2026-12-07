"use client";

import React from "react";
import MintDevTokenContent from "./MintDevTokenContent";

const MintDevTokenStandalone: React.FC = () => {
  return (
    <div className="card max-w-md mx-auto">
      <div className="card-body">
        <MintDevTokenContent />
      </div>
    </div>
  );
};

export default MintDevTokenStandalone;
