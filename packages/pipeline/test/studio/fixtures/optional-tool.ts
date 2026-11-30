/**
 * What a test that needs a tool outside the repository does when the tool is missing. Locally it skips, so a machine without the
 * tool can still run the suite. Under CI (GitHub sets CI and GITHUB_ACTIONS) it fails, because a negative control that skips there
 * proves nothing.
 */
export type OptionalToolRule = "run" | "skip" | "fail";

export function optionalToolRule(env: Readonly<Record<string, string | undefined>>, present: boolean): OptionalToolRule {
  if (present) return "run";
  const inCi = [env.CI, env.GITHUB_ACTIONS].some((value) => value !== undefined && value !== "" && value !== "false" && value !== "0");
  return inCi ? "fail" : "skip";
}
