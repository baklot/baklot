/** Upload API: https://docs.kie.ai/file-upload-api/file-stream-upload */
import * as fs from "node:fs";
import type { HostedAsset, StoredArtifact, TemporaryAssetHost } from "../../core/src/ports.ts";
import { KieError } from "./kie.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";
export class MissingAssetSourceError extends Error {
    readonly code = "MISSING_ASSET_SOURCE";
    constructor(message: string) {
        super(message);
        this.name = "MissingAssetSourceError";
    }
}
export interface KieUploadConfig {
    readonly apiKey?: string | undefined;
    readonly uploadUrl?: string | undefined;
    readonly uploadPath: string;
}
interface KieUploadResponseData {
    readonly fileUrl?: string;
    readonly downloadUrl?: string;
    readonly fileName?: string;
    readonly filePath?: string;
    readonly fileSize?: number;
    readonly mimeType?: string;
    readonly uploadedAt?: string;
}
interface KieUploadResponse {
    readonly success?: boolean;
    readonly code?: number;
    readonly msg?: string;
    readonly data?: KieUploadResponseData;
}
export class KieTemporaryAssetHost implements TemporaryAssetHost {
    readonly id = "kie-temporary-host";
    private readonly apiKey: string | undefined;
    private readonly uploadUrl: string;
    private readonly uploadPath: string;
    constructor(config: KieUploadConfig) {
        this.apiKey = config.apiKey ?? process.env.KIE_API_KEY;
        this.uploadUrl = config.uploadUrl ?? "https://kieai.redpandaai.co/api/file-stream-upload";
        if (!config.uploadPath.trim())
            throw new Error("KIE upload path is required");
        this.uploadPath = config.uploadPath;
    }
    async publish(asset: StoredArtifact, filename: string): Promise<HostedAsset> {
        const key = this.apiKey;
        if (!key) {
            throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
        }
        if (!asset || !asset.path) {
            throw new MissingAssetSourceError("Missing asset source: StoredArtifact.path is required");
        }
        if (!fs.existsSync(asset.path)) {
            throw new MissingAssetSourceError(`Asset source file not found on disk: ${asset.path}`);
        }
        let fileBuffer: Buffer;
        try {
            fileBuffer = await fs.promises.readFile(asset.path);
        }
        catch (err) {
            throw new MissingAssetSourceError(`Failed to read asset source file (${asset.path}): ${err instanceof Error ? err.message : String(err)}`);
        }
        const arrayBuffer = new ArrayBuffer(fileBuffer.byteLength);
        new Uint8Array(arrayBuffer).set(fileBuffer);
        const blob = new Blob([arrayBuffer], { type: asset.mediaType || "application/octet-stream" });
        const form = new FormData();
        form.append("file", blob, filename);
        form.append("uploadPath", this.uploadPath);
        const requestStartedAt = Date.now();
        let res: Response;
        let responseText: string;
        try {
            res = await paidFetch("kie.upload", this.uploadUrl, {
                method: "POST",
                headers: { Authorization: `Bearer ${key}` },
                body: form,
            });
            responseText = await res.text();
        }
        catch (error) {
            const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
            if (responseContainsCredential(message, key) || (error instanceof KieError && responseContainsCredential(error.responseBody, key)))
                throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
            throw error;
        }
        if (responseContainsCredential(responseText, key) || responseContainsCredential(res.statusText, key))
            throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
        if (!res.ok) {
            throw new KieError(res.status, res.status, res.statusText, responseText);
        }
        let parsed: KieUploadResponse;
        try {
            parsed = JSON.parse(responseText);
        }
        catch {
            throw new KieError(500, "MALFORMED_UPLOAD_RESPONSE", "KIE upload returned non-JSON response", responseText);
        }
        if (parsed.code !== 200 || parsed.success === false) {
            throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "KIE file stream upload failed", responseText);
        }
        const fileUrl = parsed.data?.fileUrl ?? parsed.data?.downloadUrl;
        if (!fileUrl) {
            throw new KieError(500, "NO_FILE_URL", "KIE file stream upload succeeded but returned no fileUrl or downloadUrl", responseText);
        }
        const providerTime = parsed.data?.uploadedAt ? Date.parse(parsed.data.uploadedAt) : NaN;
        const uploadTime = Number.isFinite(providerTime) && providerTime <= requestStartedAt ? providerTime : requestStartedAt;
        const expiresAt = new Date(uploadTime + 24 * 60 * 60 * 1000).toISOString();
        return {
            digest: asset.digest,
            url: fileUrl,
            expiresAt,
        };
    }
}
