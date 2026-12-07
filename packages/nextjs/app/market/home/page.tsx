"use client";

import type { NextPage } from "next";
import { MarketsView } from "~~/components/MarketsView";

// The markets home (/markets, /earn): filters + table, with every filter in the URL.
const Markets: NextPage = () => <MarketsView />;

export default Markets;
