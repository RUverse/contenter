import { rm } from "node:fs/promises";
import { probe } from "../core/ffmpeg.ts";
import type { Media, NodeContext } from "../core/types.ts";
import { downloadVideo, getVideoJob, submitVideo, type VideoJob } from "../providers/openrouter.ts";

const DONE = new Set(["completed", "failed", "cancelled", "expired"]);

/**
 * Submits a video job (or resumes the one already saved for this node), waits for it and
 * downloads the result. The job id is written to disk before polling, so an interrupted run
 * picks the same job up again instead of paying twice.
 */
export async function runVideoJob(
  modelId: string, ctx: NodeContext, buildBody: () => Promise<Record<string, unknown>>,
): Promise<Media> {
  const jobFile = Bun.file(ctx.statePath("job.json"));

  let jobId: string;
  if (await jobFile.exists()) {
    jobId = ((await jobFile.json()) as VideoJob).id;
    ctx.log(`resuming job ${jobId}`);
  } else {
    const job = await submitVideo(await buildBody());
    jobId = job.id;
    await Bun.write(jobFile, JSON.stringify(job));
    ctx.log(`submitted ${modelId} job ${jobId}`);
  }

  // poll: quick at first (fast models finish in well under a minute), then back off
  const started = Date.now();
  let job: VideoJob;
  for (let i = 0; ; i++) {
    job = await getVideoJob(jobId);
    if (DONE.has(job.status)) break;
    const elapsed = (Date.now() - started) / 1000;
    if (elapsed > 30 * 60) throw new Error(`job ${jobId} still ${job.status} after 30 min; rerun later to resume`);
    if (i % 3 === 0) ctx.log(`${job.status}… ${elapsed.toFixed(0)}s`);
    await Bun.sleep(elapsed < 60 ? 4000 : 10000);
  }

  if (job.status !== "completed") {
    await rm(jobFile.name!, { force: true }); // allow a clean retry
    throw new Error(`job ${jobId} ${job.status}: ${job.error ?? "no error message"}`);
  }

  const out = ctx.tmpPath("mp4");
  await downloadVideo(jobId, out);
  const cost = job.usage?.cost;
  if (typeof cost === "number") {
    ctx.addCost(cost);
    ctx.log(`completed, cost $${cost.toFixed(3)}`);
  }
  // keep the finished job record (id + cost) next to the cached clip for provenance
  await Bun.write(jobFile, JSON.stringify(job));
  return probe(out);
}
