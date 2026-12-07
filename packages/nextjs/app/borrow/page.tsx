"use client";

import type { NextPage } from "next";
import { BorrowFixedFlow } from "~~/components/fixedRateLoan/BorrowFixedFlow";

// The flow lives in BorrowFixedFlow so the quest dashboard can open it in a sheet; the page renders it unchanged.
const BorrowPage: NextPage = () => <BorrowFixedFlow />;

export default BorrowPage;
