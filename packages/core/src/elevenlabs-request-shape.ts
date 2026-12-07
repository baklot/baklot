/** Vendor API: https://elevenlabs.io/docs/api-reference/. The 1 to 22 second bound is engine policy. */
export type ElevenLabsRequestShapeDraft = {
    readonly kind?: string;
    readonly operationClass?: string;
    readonly voice?: {
        readonly provider: string;
        readonly id: string;
    };
    readonly settings?: unknown;
    readonly durationSeconds?: number | null;
};
export type ElevenLabsRequestShapeResult = {
    readonly usable: true;
} | {
    readonly usable: false;
    readonly reason: string;
};
export function elevenLabsRequestShape(offer: {
    readonly model: string;
    readonly operationClass?: string;
}, draft: ElevenLabsRequestShapeDraft): ElevenLabsRequestShapeResult {
    if (draft.kind === "speech") {
        if (offer.operationClass !== undefined && offer.operationClass !== "scratch-narration" && offer.operationClass !== "final-voice")
            return { usable: false, reason: "operationClass" };
        if (!draft.voice || draft.voice.provider !== "elevenLabs" || !/^[A-Za-z0-9_-]+$/.test(draft.voice.id))
            return { usable: false, reason: "voice" };
        if (draft.settings !== null) {
            if (typeof draft.settings !== "object" || draft.settings === null || Array.isArray(draft.settings))
                return { usable: false, reason: "voiceSettings" };
            for (const [name, value] of Object.entries(draft.settings)) {
                if (name === "use_speaker_boost") {
                    if (value !== null && typeof value !== "boolean")
                        return { usable: false, reason: `voiceSetting:${name}` };
                }
                else if (name === "clone_strength") {
                    if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1 || offer.model !== "eleven_v4"))
                        return { usable: false, reason: `voiceSetting:${name}` };
                }
                else
                    return { usable: false, reason: `voiceSetting:${name}` };
            }
        }
        return { usable: true };
    }
    if (draft.kind === "sound_effect") {
        if (offer.operationClass !== undefined && offer.operationClass !== "sound-effect")
            return { usable: false, reason: "operationClass" };
        if (offer.model !== "eleven_text_to_sound_v2" && offer.model !== "eleven_text_to_sound_v3")
            return { usable: false, reason: "soundModel" };
        const duration = draft.durationSeconds;
        if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 1 || duration > 22)
            return { usable: false, reason: "durationSeconds" };
        return { usable: true };
    }
    return { usable: false, reason: "requestKind" };
}
