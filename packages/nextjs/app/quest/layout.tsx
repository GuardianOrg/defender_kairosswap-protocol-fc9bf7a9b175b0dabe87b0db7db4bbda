import { PLAYBOOK_QUEST, questDescription } from "~~/utils/quests/playbookQuest";
import { PLAYBOOK_SCHEDULED } from "~~/utils/quests/playbookSchedule";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

/**
 * The /quest share card (1200×630, in the style of public/thumbnail.png), the image every invite link shows. It is
 * generic on purpose: no quest name, dates or prizes, because /quest is reused for every quest and social sites cache
 * a link's card (X for about a week), so a quest-specific image would keep showing after its quest ended. Bump ?v=
 * whenever the image changes.
 */
const QUEST_OG_IMAGE = "/quests/kairos-quests.png?v=1";

// With dates, the quest is announced: a real title, indexed. Before that /quest opens on preview hosts only
// (QuestGate), but production still renders this metadata, so it stays neutral and out of search.
export const metadata = PLAYBOOK_SCHEDULED
  ? getMetadata({
      title: PLAYBOOK_QUEST.name,
      // Built from the quest's config, so the next quest that reuses /quest describes itself.
      description: questDescription(PLAYBOOK_QUEST),
      imageRelativePath: QUEST_OG_IMAGE,
    })
  : {
      ...getMetadata({ title: "Quest", description: "Kairos quest dashboard.", imageRelativePath: QUEST_OG_IMAGE }),
      robots: { index: false, follow: false },
    };

const QuestLayout = ({ children }: { children: React.ReactNode }) => {
  return <>{children}</>;
};

export default QuestLayout;
