import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LLMError, planMoments, type LocalMomentInput } from "../src/index.js";
import { localPlannerRetry } from "../src/generated/localMomentPlan.js";

// Some OpenAI-compatible servers (LM Studio among them, per its bug tracker)
// accept only `json_schema` or `text` as response_format and answer
// `json_object` with a 400. These stubs answer the way such a server would.

const GOOD = { moments: [{ timestamp_ms: 1000, reason: "The speaker points at the item." }] };

const input: LocalMomentInput = {
  durationMs: 10_000,
  transcript: [{ startMs: 1000, endMs: 2500, text: "look at this item" }],
  interactions: [],
  clickElements: [],
  interactionSelection: "bounded sample; full stream retained locally",
};

const servers: Server[] = [];
const realDelays = localPlannerRetry.delaysMs;
beforeEach(() => {
  localPlannerRetry.delaysMs = [10, 10];
});
afterEach(() => {
  localPlannerRetry.delaysMs = realDelays;
  for (const s of servers.splice(0)) s.close();
});

type Body = Record<string, unknown>;

/** A stub provider: `answer(body, n)` gives the status and message content of request n (0-based). */
async function stub(answer: (body: Body, n: number) => { status: number; content?: string }) {
  const bodies: Body[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Body;
    const { status, content } = answer(body, bodies.length);
    bodies.push(body);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(status === 200 ? JSON.stringify({ choices: [{ message: { content } }] }) : JSON.stringify({ error: "rejected" }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { provider: { baseUrl, model: "test/model" }, bodies };
}

const asksForJsonObject = (body: Body) => (body.response_format as { type?: string } | undefined)?.type === "json_object";

/** Answers like a server that refuses `response_format: {type: "json_object"}`. */
const refusesJsonObject = (body: Body) =>
  asksForJsonObject(body) ? { status: 400 } : { status: 200, content: JSON.stringify(GOOD) };

describe("response_format", () => {
  it("asks for a JSON object first", async () => {
    const { provider, bodies } = await stub(() => ({ status: 200, content: JSON.stringify(GOOD) }));
    const { planner } = await planMoments(input, { provider });
    expect(planner).toBe("rules+model");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].response_format).toEqual({ type: "json_object" });
  });

  it("asks once more without it when the server answers json_object with a 400", async () => {
    const { provider, bodies } = await stub(refusesJsonObject);
    const { plan, planner } = await planMoments(input, { provider });
    expect(planner).toBe("rules+model");
    expect(plan.moments.map((m) => m.timestamp_ms)).toEqual([1000]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0].response_format).toEqual({ type: "json_object" });
    expect("response_format" in bodies[1]).toBe(false);
    // Otherwise the same request.
    const { response_format: _dropped, ...rest } = bodies[0];
    expect(bodies[1]).toEqual(rest);
  });

  it("does not ask for json_object again later in the same call", async () => {
    // The first plain answer is unparseable, so the planner retries; the retry goes without response_format.
    const { provider, bodies } = await stub((body, n) =>
      asksForJsonObject(body) ? { status: 400 } : { status: 200, content: n === 1 ? "not json" : JSON.stringify(GOOD) },
    );
    const { planner } = await planMoments(input, { provider });
    expect(planner).toBe("rules+model");
    expect(bodies.map(asksForJsonObject)).toEqual([true, false, false]);

    // The next call starts over with json_object.
    await planMoments(input, { provider });
    expect(bodies.map(asksForJsonObject)).toEqual([true, false, false, true, false]);
  });

  it("reports the 400 when the request without it is refused too", async () => {
    const { provider, bodies } = await stub(() => ({ status: 400 }));
    const err = await planMoments(input, { provider }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LLMError);
    expect((err as LLMError).upstreamStatus).toBe(400);
    expect((err as LLMError).transient).toBe(false);
    // One request with response_format, one without, and no planner retries for a 400.
    expect(bodies.map(asksForJsonObject)).toEqual([true, false]);
  });

  it("does not resend on other client errors", async () => {
    const { provider, bodies } = await stub(() => ({ status: 401 }));
    const err = await planMoments(input, { provider }).catch((e: unknown) => e);
    expect((err as LLMError).upstreamStatus).toBe(401);
    expect(bodies).toHaveLength(1);
  });
});
