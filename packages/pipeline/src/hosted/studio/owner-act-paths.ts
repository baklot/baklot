import { hostedAccountKey } from "../production-state.ts";
import { studioDigest } from "./contract.ts";

export function ownerActChallengePath(accountId: string, challengeId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/ownerActChallenges/${Buffer.from(challengeId, "utf8").toString("base64url")}`;
}

export function ownerActConsumedPath(accountId: string, challengeId: string): string {
 return `${ownerActChallengePath(accountId, challengeId)}/consumed/current`;
}

export function ownerActId(challengeId: string): string {
 return `owner-act-${studioDigest({ challengeId })}`;
}

export function ownerActPath(accountId: string, actId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/ownerActs/${Buffer.from(actId, "utf8").toString("base64url")}`;
}
