/**
 * Run: pnpm test:predict
 *
 * snapshotCache, on a clock the test moves: one read per fresh window however many requests, a stale result served
 * while a slow read runs, a failed read never emptying the cache, and a stuck read replaced.
 */
import { snapshotCache } from "./snapshotCache";

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail)}`);
};

/** A read the test settles by hand. */
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise(r => setTimeout(r, 0));

const run = async () => {
  let clock = 0;
  const cache = snapshotCache<string>({
    freshMs: 3_000,
    staleMs: 30_000,
    waitMs: 20,
    stuckMs: 15_000,
    now: () => clock,
  });
  let reads = 0;
  const pending: ReturnType<typeof deferred<string>>[] = [];
  const read = () => {
    reads++;
    const d = deferred<string>();
    pending.push(d);
    return d.promise;
  };

  const a = cache("k", read);
  const b = cache("k", read);
  pending[0].resolve("v1");
  const [va, vb] = await Promise.all([a, b]);
  check("a cold cache waits for one shared read", va === "v1" && vb === "v1" && reads === 1, reads);

  clock = 2_999;
  check("a fresh result is served without a read", (await cache("k", read)) === "v1" && reads === 1, reads);

  clock = 3_000;
  check("a slow read serves the stale result", (await cache("k", read)) === "v1" && reads === 2, reads);
  check("requests meanwhile share the running read", (await cache("k", read)) === "v1" && reads === 2, reads);
  pending[1].resolve("v2");
  await tick();
  check("once it lands, it is served", (await cache("k", read)) === "v2" && reads === 2, reads);

  clock = 7_000;
  const quick = cache("k", read);
  pending[2].resolve("v3");
  check("a quick read is waited for", (await quick) === "v3", null);

  clock = 11_000;
  const failing = cache("k", read);
  pending[3].reject(new Error("rpc down"));
  check("a failed read serves the last result", (await failing) === "v3", null);
  const retry = cache("k", read);
  pending[4].resolve("v4");
  check("and the next request reads again", (await retry) === "v4" && reads === 5, reads);

  clock = 11_000 + 30_000;
  const old = cache("k", read);
  pending[5].reject(new Error("rpc down"));
  let failed = false;
  await old.catch(() => (failed = true));
  check("past staleMs a failed read fails the request", failed, null);
  const fresh = cache("k", read);
  pending[6].resolve("v5");
  check("rather than serve a result that old", (await fresh) === "v5", null);

  clock = 50_000;
  check("a stuck read serves the stale result", (await cache("k", read)) === "v5" && reads === 8, reads);
  clock = 50_000 + 14_999;
  await cache("k", read);
  check("it isn't replaced before stuckMs", reads === 8, reads);
  clock = 50_000 + 15_000;
  const replaced = cache("k", read);
  check("it is at stuckMs", reads === 9, reads);
  pending[8].resolve("v6");
  await replaced;
  clock += 1;
  check("the replacement's result is served", (await cache("k", read)) === "v6", null);
  pending[7].resolve("late");
  await tick();
  check("the stuck read landing late doesn't replace it", (await cache("k", read)) === "v6", null);

  const other = cache("other", read);
  pending[9].resolve("o1");
  check("each key has its own entry", (await other) === "o1" && (await cache("k", read)) === "v6", null);
};

run().then(() => {
  if (failures > 0) {
    console.error(`\n${failures} failed`);
    process.exit(1);
  }
  console.log("\nAll passed");
});
