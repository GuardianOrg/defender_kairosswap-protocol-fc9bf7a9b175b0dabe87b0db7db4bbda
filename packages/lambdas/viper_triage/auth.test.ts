import { createTokenResolver } from "./src/auth";

// Mock the Secrets Manager client to count fetches and drive TTL behaviour.
const sendMock = jest.fn();
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn().mockImplementation(() => ({ send: (...a: unknown[]) => sendMock(...a) })),
  GetSecretValueCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));

function secretPayload(tokens: Record<string, string>) {
  return { SecretString: JSON.stringify({ TOKENS: JSON.stringify(tokens) }) };
}

beforeEach(() => sendMock.mockReset());

describe("createTokenResolver", () => {
  it("resolves known tokens to names and unknown to null", async () => {
    sendMock.mockResolvedValue(secretPayload({ tok1: "Vince", tok2: "Alice" }));
    const r = createTokenResolver("secret", () => 0);
    expect(await r.resolve("tok1")).toBe("Vince");
    expect(await r.resolve("tok2")).toBe("Alice");
    expect(await r.resolve("nope")).toBeNull();
    expect(await r.resolve("")).toBeNull();
  });

  it("rejects prototype-chain keys instead of authenticating them (auth bypass)", async () => {
    sendMock.mockResolvedValue(secretPayload({ tok1: "Vince" }));
    const r = createTokenResolver("secret", () => 0);
    // A valid token still resolves to its display name.
    expect(await r.resolve("tok1")).toBe("Vince");
    // Inherited Object.prototype keys must NOT authenticate.
    expect(await r.resolve("constructor")).toBeNull();
    expect(await r.resolve("__proto__")).toBeNull();
    expect(await r.resolve("toString")).toBeNull();
    expect(await r.resolve("hasOwnProperty")).toBeNull();
    expect(await r.resolve("valueOf")).toBeNull();
  });

  it("caches within the TTL and re-fetches after it (revocation propagates)", async () => {
    sendMock
      .mockResolvedValueOnce(secretPayload({ tok1: "Vince" }))
      .mockResolvedValueOnce(secretPayload({})); // tok1 revoked on the 2nd fetch
    let clock = 0;
    const r = createTokenResolver("secret", () => clock);

    expect(await r.resolve("tok1")).toBe("Vince");
    clock = 60_000; // within 5-min TTL → cached, no new fetch
    expect(await r.resolve("tok1")).toBe("Vince");
    expect(sendMock).toHaveBeenCalledTimes(1);

    clock = 5 * 60_000 + 1; // past TTL → re-fetch, token now gone
    expect(await r.resolve("tok1")).toBeNull();
    expect(sendMock).toHaveBeenCalledTimes(2);
  });
});
