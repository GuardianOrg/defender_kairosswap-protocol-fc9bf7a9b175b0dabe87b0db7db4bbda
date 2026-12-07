import { redactUrl } from "../shared";

// Guards the sanitization contract used by updateRateIndex() before logging the
// resolved primary RPC endpoint. The endpoint (ETH_NODE_URL_*) embeds a live
// provider API key in its path, so logging it verbatim would leak a replayable
// credential into CloudWatch. redactUrl() must strip the path/query entirely.
describe("redactUrl (RPC endpoint logging)", () => {
  // Synthetic, non-secret placeholders — never a real key.
  const FAKE_KEY = "FAKE_API_KEY_0000000000000000";

  it("strips the API-key path from a QuikNode-style URL", () => {
    const url = `https://example-quiknode.quiknode.pro/${FAKE_KEY}/`;
    const redacted = redactUrl(url);

    expect(redacted).not.toContain(FAKE_KEY);
    expect(redacted).toBe("https://example-quiknode.quiknode.pro/<redacted>");
  });

  it("strips the API-key path from an Alchemy-style URL", () => {
    const url = `https://base-mainnet.g.alchemy.com/v2/${FAKE_KEY}`;
    const redacted = redactUrl(url);

    expect(redacted).not.toContain(FAKE_KEY);
    expect(redacted).toBe("https://base-mainnet.g.alchemy.com/<redacted>");
  });

  it("drops any query string that could carry a credential", () => {
    const url = `https://rpc.example.com/path?apikey=${FAKE_KEY}`;
    const redacted = redactUrl(url);

    expect(redacted).not.toContain(FAKE_KEY);
    expect(redacted).toBe("https://rpc.example.com/<redacted>");
  });

  it("degrades safely on an unparseable value", () => {
    expect(redactUrl("not a url")).toBe("<unparseable>");
  });
});
