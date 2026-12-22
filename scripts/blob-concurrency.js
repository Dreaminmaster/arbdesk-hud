import { BlobStore } from "../server/store.js";

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function disturbedError() {
  return new TypeError("Response body object should not be disturbed or locked");
}

function createFakeBlobClient() {
  let payload = null;
  let outstanding = null;
  let getCalls = 0;
  let putCalls = 0;
  let failNextGets = 0;

  function markConsumed() {
    if (outstanding) outstanding.consumed = true;
  }

  function makeStream(text) {
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const originalGetReader = stream.getReader.bind(stream);
    stream.getReader = (...args) => {
      if (stream.locked || outstanding?.consumed) throw disturbedError();
      markConsumed();
      return originalGetReader(...args);
    };
    return stream;
  }

  return {
    stats() {
      return { getCalls, putCalls, failNextGets };
    },
    failGets(count = 1) {
      failNextGets = count;
    },
    client: {
      async get() {
        getCalls += 1;
        if (outstanding && !outstanding.consumed) {
          throw disturbedError();
        }
        if (failNextGets > 0) {
          failNextGets -= 1;
          throw new Error("transient blob read failed");
        }
        if (payload == null) return null;
        const stream = makeStream(payload);
        outstanding = { consumed: false, stream };
        return {
          statusCode: 200,
          stream,
          blob: { url: "https://blob.example.invalid/arbdesk-hud/state.json" },
        };
      },
      async put(_pathname, body) {
        putCalls += 1;
        payload = typeof body === "string" ? body : await new Response(body).text();
        outstanding = null;
        return { url: "https://blob.example.invalid/arbdesk-hud/state.json" };
      },
      async head() {
        if (payload == null) {
          const error = new Error("Vercel Blob: not found");
          error.status = 404;
          throw error;
        }
        return { url: "https://blob.example.invalid/arbdesk-hud/state.json" };
      },
    },
  };
}

export async function runBlobConcurrencyTest() {
  const fake = createFakeBlobClient();
  const store = new BlobStore(fake.client);

  await store.saveSnapshot({ route: "VVV/USDT", at: "t0" }, 1_000);
  await store.upsertJob({ id: "job-1", route: "VVV/USDT" }, 1_000, 1_000);
  await store.upsertEquity({
    at: 1_000,
    dailyPnl: 1,
    totalExposureUsd: 2,
    equityUsd: 3,
  });

  const readers = Array.from({ length: 24 }, (_, index) =>
    Promise.all([
      store.getSnapshot(),
      store.listJobs(),
      store.listEquity(),
      store.getJob("job-1"),
    ]).then(([snapshot, jobs, equity, job]) => ({ index, snapshot, jobs, equity, job }))
  );

  const writers = [
    store.saveSnapshot({ route: "VVV/USDT", at: "t1" }, 2_000),
    store.upsertJob({ id: "job-2", route: "BTC/USDT" }, 2_000, 2_000),
    store.upsertEquity({
      at: 2_000,
      dailyPnl: 4,
      totalExposureUsd: 5,
      equityUsd: 6,
    }),
  ];

  const results = await Promise.all([...readers, ...writers]);
  const reads = results.slice(0, readers.length);
  for (const row of reads) {
    assert(row.snapshot?.payload?.route === "VVV/USDT", "concurrent snapshot read lost payload");
    assert(Array.isArray(row.jobs) && row.jobs.length >= 1, "concurrent job list was empty");
    assert(Array.isArray(row.equity) && row.equity.length >= 1, "concurrent equity list was empty");
    assert(row.job?.id === "job-1", "concurrent job lookup missed job-1");
  }

  const snapshot = await store.getSnapshot();
  const jobs = await store.listJobs();
  const equity = await store.listEquity();
  assert(snapshot?.receivedAt === 2_000, "write did not persist latest snapshot");
  assert(jobs.some((job) => job.id === "job-2"), "concurrent write lost job-2");
  assert(equity.some((point) => point.at === 2_000), "concurrent write lost equity point");

  fake.failGets(3);
  const fallbackSnapshot = await store.getSnapshot();
  const fallbackJobs = await store.listJobs();
  assert(fallbackSnapshot?.payload?.route === "VVV/USDT", "transient blob error did not fall back to memory");
  assert(fallbackJobs.some((job) => job.id === "job-1"), "transient blob error lost in-memory jobs");

  const stats = fake.stats();
  assert(stats.putCalls >= 4, "expected blob writes during concurrency test");
  console.log("blob concurrency ok", stats);
}

const isDirect = process.argv[1] && process.argv[1].endsWith("blob-concurrency.js");
if (isDirect) {
  runBlobConcurrencyTest().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
