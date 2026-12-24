import { getTranslations } from "next-intl/server";

import { PageHeader, Panel } from "@/components/app-shell";
import { TrashList } from "@/components/notes/trash-list";
import { requireAccess } from "@/lib/rbac";

/**
 * What this person deleted, and what of his others deleted. Restoring and
 * deleting for good run through `/api/access/trash`, which checks every step.
 */
export default async function TrashPage() {
  await requireAccess();
  const t = await getTranslations("trash");
  return (
    <div className="space-y-6">
      <PageHeader
        kicker={t("kicker")}
        title={t("title")}
        titleMuted={t("titleMuted")}
        description={t("intro")}
      />
      <Panel>
        <div className="p-5 md:px-[22px]">
          <TrashList />
        </div>
      </Panel>
    </div>
  );
}
