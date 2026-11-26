import { unlink } from "node:fs/promises";
import { probe } from "../core/ffmpeg.ts";
import type { Media, NodeContext } from "../core/types.ts";
import type { VideoDriver } from "../providers/openrouter.ts";

const DONE = new Set(["completed", "failed", "cancelled", "expired"]);

/**
 * Submits a video job (or resumes the one already saved for this node), waits for it and
 * downloads the result. The job id is written to disk before polling, so an interrupted run
 * picks the same job up again instead of paying twice. Works with any provider's driver.
 */
export async function runVideoJob(label: string, ctx: NodeContext, driver: VideoDriver): Promise<Media> {
  const jobFile = Bun.file(ctx.statePath("job.json"));

  let jobId: string;
  if (await jobFile.exists()) {
    jobId = ((await jobFile.json()) as { id: string }).id;
    ctx.log(`resuming job ${jobId}`);
  } else {
    jobId = (await driver.submit()).id;
    await Bun.write(jobFile, JSON.stringify({ id: jobId, status: "pending" }));
    ctx.log(`submitted ${label} job ${jobId}`);
  }

  // poll: quick at first (fast models finish in well under a minute), then back off
  const started = Date.now();
  let job: Awaited<ReturnType<VideoDriver["get"]>>;
  for (let i = 0; ; i++) {
    job = await driver.get(jobId);
    if (DONE.has(job.status)) break;
    const elapsed = (Date.now() - started) / 1000;
    if (elapsed > 30 * 60) throw new Error(`job ${jobId} still ${job.status} after 30 min; rerun later to resume`);
    if (i % 3 === 0) ctx.log(`${job.status}… ${elapsed.toFixed(0)}s`);
    await Bun.sleep(elapsed < 60 ? 4000 : 10000);
  }

  if (job.status !== "completed") {
    await unlink(jobFile.name!).catch(() => {}); // allow a clean retry
    throw new Error(`job ${jobId} ${job.status}: ${job.error ?? "no error message"}`);
  }

  const out = ctx.tmpPath("mp4");
  await driver.download(jobId, out);
  if (typeof job.cost === "number" && job.cost > 0) {
    ctx.addCost(job.cost);
    ctx.log(`completed, cost $${job.cost.toFixed(3)}`);
  }
  // keep the finished job record (id + cost) next to the cached clip for provenance
  await Bun.write(jobFile, JSON.stringify({ id: jobId, ...job }));
  return probe(out);
}
