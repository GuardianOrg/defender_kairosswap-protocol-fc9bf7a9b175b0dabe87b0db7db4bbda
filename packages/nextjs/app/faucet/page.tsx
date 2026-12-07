"use client";

import React from "react";
import type { NextPage } from "next";
import MintDevTokenStandalone from "~~/components/MintDevTokenStandalone";

const FaucetPage: NextPage = () => {
  return (
    <div className="container mx-auto px-4 pt-8 pb-6">
      <div className="flex flex-col items-center justify-center min-h-[60vh]">
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold mb-4">Test Token Faucet</h1>
        </div>

        <MintDevTokenStandalone />
      </div>
    </div>
  );
};

export default FaucetPage;
