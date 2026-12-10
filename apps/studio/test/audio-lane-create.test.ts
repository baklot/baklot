import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { createPodcast } from "../proof/lanes/l-ij-audio.ts";
import { selectLaneFiles } from "../proof/lanes.ts";

function fakePage(fail = false) {
  const fills: Record<string, string> = {};
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},
    fill: async (selector: string, value: string) => { fills[selector] = value; },
    selectOption: async () => {},
    getByLabel: () => ({ check: async () => {} }),
    inputValue: async () => "audio",
    click: async () => {},
    waitForURL: async () => { if (fail) throw new Error("navigation timed out"); },
    url: () => fail ? "http://localhost/studio/new" : "http://localhost/studio/podcast%201/brief",
    locator: () => ({ textContent: async () => "A client with that name already exists" }),
  } as unknown as Page;
  return { page, fills };
}

test("audio lanes create separate clients and return the created production", async () => {
  const interview = fakePage();
  const delivery = fakePage();
  expect(await createPodcast(interview.page, "http://localhost", "l-ij-audio")).toBe("podcast 1");
  expect(await createPodcast(delivery.page, "http://localhost", "l-deliv-audio")).toBe("podcast 1");
  expect(interview.fills["#new-client-name"]).toBe("Audio proof client (l-ij-audio)");
  expect(delivery.fills["#new-client-name"]).toBe("Audio proof client (l-deliv-audio)");
});

test("audio creation failure identifies the lane and visible refusal", async () => {
  const { page } = fakePage(true);
  await expect(createPodcast(page, "http://localhost", "l-deliv-audio")).rejects.toThrow(
    'l-deliv-audio: podcast did not open its brief: url=http://localhost/studio/new status="A client with that name already exists"',
  );
});

test("the long audio proof runs explicitly or with all lanes, but not in the default sweep", () => {
  const files = ["l-ij-audio.ts", "l-deliv-audio.ts", "l-edit.ts"];
  expect(selectLaneFiles(files, [])).toEqual(["l-deliv-audio.ts"]);
  expect(selectLaneFiles(files, ["--lane", "l-ij-audio"])).toEqual(["l-ij-audio.ts"]);
  expect(selectLaneFiles(files, ["--all"])).toEqual(["l-deliv-audio.ts", "l-edit.ts", "l-ij-audio.ts"]);
});
