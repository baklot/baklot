import { api, type StudioLoudnessOption, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { CHOOSE_A_STANDARD, stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";

/** The Mix stage's words for how loud the film plays (L-EDIT 6.7). */
export const LOUDNESS_TITLE = "How loud it plays";
export const LOUDNESS_LEAD = "Choose the standard this film is mixed to. The mix agent mixes to it and a tool measures the mix against it.";
export const OWNER_CHOOSES = "The owner chooses how loud the film plays.";
export const USE_THIS_STANDARD = "Use this standard";

/** A standard as its radio names it: `${name}: ${target} LUFS, loudest peak ${peak} dB`, the numbers as the server sent them. */
export function loudnessLabel(option: StudioLoudnessOption): string {
  return `${option.name}: ${option.targetLufs} LUFS, loudest peak ${option.maxTruePeakDbfs} dB`;
}

/** The line once the standard is chosen. */
export function mixedTo(option: StudioLoudnessOption): string {
  return `Mixed to ${loudnessLabel(option)}.`;
}

/**
 * Under Mix's made region: the owner's choice of standard while none is chosen, a radio for each standard the server lists
 * in a fieldset whose legend is the section's heading; everyone else's line that the owner chooses; and once one is chosen,
 * the standard the film is mixed to. Use this standard posts the standard with the view digest the page was drawn from, so
 * a stage that moved is refused rather than changed, and reads the stage again; a refusal is said under the button.
 */
export function loudnessSection(view: StudioStageView, actions: StageScreenActions): HTMLElement | null {
  const choice = view.loudness;
  if (choice === undefined) return null;
  if (choice.chosen !== null) return h("p", { class: "read loudness-chosen" }, mixedTo(choice.chosen));
  if (!choice.canChoose) return h("p", { class: "read loudness-owner" }, OWNER_CHOOSES);
  const radios = choice.standards.map((option) => h("input", { type: "radio", name: "loudness-standard", value: option.id, id: `loudness-${option.id}` }));
  const status = h("p", { class: "loudness-status", role: "status" });
  const submit = h("button", { type: "submit", class: "lit", "data-primary": true }, USE_THIS_STANDARD);
  const form = h(
    "form",
    { class: "loudness-form", "data-action": "loudness", novalidate: true },
    h(
      "fieldset",
      { "aria-describedby": "loudness-lead" },
      h("legend", null, h("h2", { id: "loudness-h" }, LOUDNESS_TITLE)),
      h("p", { id: "loudness-lead", class: "loudness-lead" }, LOUDNESS_LEAD),
      h("div", { class: "loudness-options" }, choice.standards.map((option, index) => h(
        "label",
        { class: "loudness-option", for: `loudness-${option.id}` },
        radios[index],
        // Name and numbers set apart, read as one label: the text is the spec's whole sentence.
        h("span", { class: "loudness-name" }, `${option.name}:`),
        h("span", { class: "loudness-numbers" }, ` ${option.targetLufs} LUFS, loudest peak ${option.maxTruePeakDbfs} dB`),
      ))),
    ),
    h("div", { class: "toolbar" }, submit),
    status,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const chosen = radios.find((radio) => radio.checked);
    if (chosen === undefined) {
      status.textContent = CHOOSE_A_STANDARD;
      radios[0]?.focus();
      return;
    }
    submit.disabled = true;
    status.textContent = "";
    void api.chooseLoudness(view.productionId, { viewDigest: view.viewDigest, standard: chosen.value })
      .then(() => actions.reload())
      .catch((error: unknown) => {
        status.textContent = stageRefusal(error);
        submit.disabled = false;
      });
  });
  return h("section", { class: "loudness-choice glass-pane", "aria-labelledby": "loudness-h" }, form);
}
