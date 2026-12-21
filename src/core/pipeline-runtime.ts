import { DeployError } from "../types";
import {
  resolvePublicDeployRelease, downloadVerifiedPublicRelease, type ReleaseArtifact
} from "./public-release";

/** Verified archive for exactly this SHA/digest (fails if nightly has moved on). */
export async function loadPinnedRelease(github: typeof fetch, sha: string, artifactDigest: string): Promise<ReleaseArtifact> {
  let pointer;
  try {
    pointer = await resolvePublicDeployRelease(sha, github);
  } catch (error) {
    // Nightly keeps only the newest build: once its pointer moves, the pinned one is unavailable.
    if (error instanceof DeployError && error.code === "UNAVAILABLE" && error.status === 409) {
      throw new DeployError("SOURCE_MOVED", "A newer official build replaced the reviewed one. Start the deployment again.", 409);
    }
    throw error;
  }
  if (pointer.artifactDigest !== artifactDigest) {
    throw new DeployError("SOURCE_MOVED", "The official build for this commit changed. Start the deployment again.", 409);
  }
  return downloadVerifiedPublicRelease(pointer, github);
}

export async function checkHealth(url: string): Promise<boolean> {
  try {
    const response = await fetch(url + "/healthz", {
      redirect: "manual", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null) as { ok?: unknown; service?: unknown } | null;
    return body?.ok === true && body.service === "insightflare";
  } catch {
    return false;
  }
}
