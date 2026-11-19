import type { FetchHandler, WireFake } from "./kit.ts";
import { STUDIO_FAKE_HOSTS } from "./studio-hosts.ts";

type MountedFake = Pick<WireFake, "fetch">;
export type StudioWireFakes = Partial<Record<"fal" | "atlasCloud" | "kie" | "oxen" | "elevenLabs" | "openai" | "gemini", MountedFake>>;


/** Mount every supplied provider's API and fake output hosts without a network fallback. */
export function mountStudioWireFakes(fakes: StudioWireFakes): FetchHandler {
  const mounts: Record<string, MountedFake> = {};
  for (const provider of Object.keys(STUDIO_FAKE_HOSTS) as (keyof StudioWireFakes)[]) {
    const fake = fakes[provider];
    if (fake !== undefined) for (const host of STUDIO_FAKE_HOSTS[provider]) mounts[host] = fake;
  }
  return mountWireFakes(mounts);
}

/** Route only explicitly mounted provider hosts; an unexpected request never reaches the network. */
export function mountWireFakes(mounts: Readonly<Record<string, MountedFake>>): FetchHandler {
  return (input, init) => {
    const target = input instanceof Request ? input.url : String(input);
    const url = new URL(target);
    const fake = Object.hasOwn(mounts, url.hostname) ? mounts[url.hostname] : undefined;
    if (url.protocol !== "https:" || url.port || url.username || url.password || fake === undefined) throw new Error(`unmounted fake host ${url.hostname}`);
    return fake.fetch(input, init);
  };
}
