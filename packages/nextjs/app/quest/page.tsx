import { QuestGate } from "./_components/QuestGate";
import { QuestDashboard } from "~~/components/quest/QuestDashboard";

export default function QuestPage() {
  return (
    <QuestGate>
      <QuestDashboard />
    </QuestGate>
  );
}
