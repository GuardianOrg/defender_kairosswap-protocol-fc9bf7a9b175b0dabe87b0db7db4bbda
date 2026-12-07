"use client";

import { type ReactNode, useEffect, useState } from "react";
import { notFound } from "next/navigation";
import { LoadingState } from "~~/components/ui/LoadingState";
import { playbookOpenOn } from "~~/utils/quests/playbookSchedule";

/**
 * /quest is not found until the quest has a start (NEXT_PUBLIC_PLAYBOOK_QUEST_START), except on a preview host,
 * where it counts a rolling week for testing. The host is read in the browser, so the server and the first client
 * render show the loading state and the decision follows on mount.
 */
export const QuestGate = ({ children }: { children: ReactNode }) => {
  const [open, setOpen] = useState<boolean>();
  useEffect(() => setOpen(playbookOpenOn(window.location.hostname)), []);
  if (open === undefined) return <LoadingState />;
  if (!open) notFound();
  return <>{children}</>;
};
