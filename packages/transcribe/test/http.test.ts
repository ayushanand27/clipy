import { describe, expect, it } from "vitest";
import { joinUrl, ProviderError } from "../src/providers/http.js";

describe("ProviderError messages", () => {
  it.each([
    [401, "openai transcription failed (HTTP 401): check the API key"],
    [403, "openai transcription failed (HTTP 403): check the API key"],
    [413, "openai transcription failed (HTTP 413): the audio is too large for this provider"],
    [429, "openai transcription failed (HTTP 429): rate limited, try again later"],
  ])("HTTP %i has its own message", (status, message) => {
    const err = new ProviderError("openai", status);
    expect(err.message).toBe(message);
    expect(err.status).toBe(status);
  });

  it("adds the detail to another status", () => {
    expect(new ProviderError("deepgram", 500, "the answer was not valid JSON").message).toBe(
      "deepgram transcription failed (HTTP 500): the answer was not valid JSON",
    );
  });

  it("gives only the status for another status without a detail", () => {
    expect(new ProviderError("deepgram", 500).message).toBe("deepgram transcription failed (HTTP 500)");
  });

  it("gives the detail when there is no status", () => {
    const err = new ProviderError("gemini", undefined, "network error (ECONNREFUSED)");
    expect(err.message).toBe("gemini transcription failed: network error (ECONNREFUSED)");
    expect(err.status).toBeUndefined();
  });

  it("says the provider could not be reached when there is no status and no detail", () => {
    expect(new ProviderError("gemini").message).toBe("gemini transcription failed: the provider could not be reached");
  });

  it.each([401, 403, 413, 429])("never puts a detail in the message for HTTP %i", (status) => {
    const secret = "sk-secret-key-in-a-detail transcript words";
    const withDetail = new ProviderError("elevenlabs", status, secret);
    expect(withDetail.message).not.toContain(secret);
    expect(withDetail.message).not.toContain("sk-secret");
    expect(withDetail.message).toBe(new ProviderError("elevenlabs", status).message);
  });

  it("is an Error named ProviderError that keeps the provider and status", () => {
    const err = new ProviderError("assemblyai", 429);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ProviderError");
    expect(err.provider).toBe("assemblyai");
    expect(err.status).toBe(429);
  });
});

describe("joinUrl", () => {
  it.each([
    ["https://api.example.com/v1", "audio/transcriptions"],
    ["https://api.example.com/v1/", "audio/transcriptions"],
    ["https://api.example.com/v1", "/audio/transcriptions"],
    ["https://api.example.com/v1/", "/audio/transcriptions"],
    ["https://api.example.com/v1///", "///audio/transcriptions"],
  ])("joins %j and %j with one slash", (base, path) => {
    expect(joinUrl(base, path)).toBe("https://api.example.com/v1/audio/transcriptions");
  });

  it("keeps slashes inside the base and the path", () => {
    expect(joinUrl("http://127.0.0.1:8080/a/b//", "//c/d")).toBe("http://127.0.0.1:8080/a/b/c/d");
  });
});
