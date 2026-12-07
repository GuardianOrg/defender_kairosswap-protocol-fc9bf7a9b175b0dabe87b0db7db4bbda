import { TriageStore, ConflictError, type TriageMap } from "./src/store";

jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn(),
  GetObjectCommand: jest.fn().mockImplementation((input: unknown) => ({ __type: "get", input })),
  PutObjectCommand: jest.fn().mockImplementation((input: unknown) => ({ __type: "put", input })),
}));

const preconditionErr = { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } };
const notFoundErr = { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } };

function getOk(map: TriageMap, etag = '"e1"') {
  return { Body: { transformToString: async () => JSON.stringify(map) }, ETag: etag };
}

function storeWith(send: jest.Mock) {
  const client = { send } as unknown as import("@aws-sdk/client-s3").S3Client;
  return new TriageStore("b", "k", client, () => Promise.resolve()); // no backoff delay
}

describe("TriageStore.transact", () => {
  it("reads, mutates, and conditionally puts on the first try", async () => {
    const send = jest.fn().mockResolvedValueOnce(getOk({})).mockResolvedValueOnce({});
    const store = storeWith(send);
    const result = await store.transact(map => {
      map["VIP-1"] = { status: "resolved", at: "t" };
      return map["VIP-1"];
    });
    expect(result).toEqual({ status: "resolved", at: "t" });
    const putCall = send.mock.calls[1][0];
    expect(putCall.__type).toBe("put");
    expect(putCall.input.IfMatch).toBe('"e1"'); // conditional on the read ETag
  });

  it("uses IfNoneMatch:* when the object does not exist yet", async () => {
    const send = jest.fn().mockRejectedValueOnce(notFoundErr).mockResolvedValueOnce({});
    const store = storeWith(send);
    await store.transact(map => (map["VIP-1"] = { status: "open", at: "t" }));
    expect(send.mock.calls[1][0].input.IfNoneMatch).toBe("*");
  });

  it("retries on a precondition failure then succeeds", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce(getOk({})) // read 1
      .mockRejectedValueOnce(preconditionErr) // put 1 → 412
      .mockResolvedValueOnce(getOk({}, '"e2"')) // read 2
      .mockResolvedValueOnce({}); // put 2 → ok
    const store = storeWith(send);
    const res = await store.transact(() => "done");
    expect(res).toBe("done");
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("throws ConflictError after exhausting retries", async () => {
    const send = jest.fn().mockImplementation((cmd: { __type: string }) =>
      cmd.__type === "get" ? Promise.resolve(getOk({})) : Promise.reject(preconditionErr),
    );
    const store = storeWith(send);
    await expect(store.transact(() => 1)).rejects.toBeInstanceOf(ConflictError);
  });

  it("getAll returns an empty map when the object is missing", async () => {
    const send = jest.fn().mockRejectedValueOnce(notFoundErr);
    expect(await storeWith(send).getAll()).toEqual({});
  });
});
