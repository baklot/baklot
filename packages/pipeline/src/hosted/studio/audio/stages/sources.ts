import type { RightsRecord } from "../../../../../../core/src/studio/rights.ts";
import { StateValueIntegrityError } from "../../../state-values.ts";
import { readStudioArtifact } from "../../artifact-store.ts";
import { dayMonthOf, personNameOf, UNKNOWN_MAKER } from "../../production-stage-support.ts";
import { ledgerRights } from "../../production-rights.ts";
import { studioRightsCover } from "../../rights-ledger.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { studioAudioPlanOf } from "../plan.ts";

function grantFor(records: readonly RightsRecord[], use: RightsRecord): RightsRecord | null {
  const grants = records.filter((record) => record.cites === null && record.useId === use.cites);
  return grants.length === 1 && grants[0]!.kind === use.kind && grants[0]!.subject === use.subject ? grants[0]! : null;
}

export const stage: StudioStageModule = {
  async made(ctx) {
    const sources = [...ctx.binding.artifacts.values()].filter((item) =>
      (item.type === "source" && item.artifactId.startsWith("source/")) || (item.type === "recording" && item.artifactId.startsWith("recording/")))
      .sort((a, b) => a.artifactId.localeCompare(b.artifactId));
    const [rights, files] = await Promise.all([
      ledgerRights(ctx.rt.db, ctx.address),
      Promise.all(sources.map(async (source) => {
        const artifact = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: source.artifactId, revision: source.revision });
        if (artifact === null || artifact.revision.digest !== source.digest) throw new StateValueIntegrityError("the source file revision is missing");
        const media = ctx.rt.media ? await ctx.rt.media.store.stat(ctx.address, source.digest) : null;
        const author = artifact.revision.author;
        const addedBy = author.kind === "person" ? await personNameOf(ctx, author.accountId)
          : author.kind === "system" ? author.component : author.clientId;
        return [source.artifactId, source.type === "recording" ? "Recording" : "Source file", addedBy, media === null ? "Unavailable" : `${media.bytes} bytes`, source.digest];
      })),
    ]);
    const plan = studioAudioPlanOf(ctx.binding);
    const names = new Map((plan?.cast ?? []).flatMap((person) => person.role === "known_person" ? [[person.personId, person.name] as const] : []));
    const at = new Date((ctx.rt.clock ?? Date.now)()).toISOString();
    const cited = new Map<string, RightsRecord[]>();
    for (const use of rights) {
      if (use.cites === null) continue;
      const key = JSON.stringify([use.cites, use.kind, use.subject]);
      const group = cited.get(key) ?? [];
      group.push(use);
      cited.set(key, group);
    }
    const grants = [...cited.values()].map((uses) => {
      const use = uses[0]!;
      const grant = grantFor(rights, use);
      if (grant === null) return [names.get(use.subject) ?? use.subject, "Missing", "Not recorded", `Grant ${use.cites}`];
      const covered = uses.every((entry) => studioRightsCover(rights, {
        kind: entry.kind, subject: entry.subject, at, cites: entry.cites, terms: entry.terms, scope: entry.scope, scopeId: entry.scopeId,
      }).covered);
      const consent = covered ? "On record" : grant.status === "withdrawn" ? "Withdrawn" : "Not covered";
      const covers = [grant.scopeId === undefined ? grant.scope : `${grant.scope}: ${grant.scopeId}`,
        grant.terms.commercialUse === "allowed" ? "Commercial use allowed" : "No commercial use",
        grant.terms.territory, grant.terms.expires === undefined ? undefined : `Ends ${grant.terms.expires}`].filter(Boolean).join(", ");
      return [names.get(grant.subject) ?? grant.subject, consent, dayMonthOf(grant.recordedAt), covers];
    });
    return {
      kind: "table", madeBy: ctx.madeBy ?? UNKNOWN_MAKER,
      blocks: [
        { type: "table", head: ["File", "What", "Added by", "Size", "SHA-256"], rows: files },
        { type: "table", head: ["Who", "Consent", "Given", "Covers"], rows: grants },
      ],
    };
  },
};
