import { admin, json } from "../_shared/clients.ts";

const equalSecret = (a: string, b: string) => {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" } });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const expected = Deno.env.get("SCAN_WORKER_SECRET") ?? "";
  const supplied = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!expected || !equalSecret(expected, supplied)) return json({ error: "Unauthorized" }, 401);

  const db = admin();
  try {
    const body = await req.json();
    if (body.action === "claim") {
      const { data, error } = await db.rpc("claim_next_malware_scan_job");
      if (error) throw error;
      const job = data?.[0];
      if (!job) return json({ job: null });
      const { data: signed, error: signError } = await db.storage
        .from("software-private").createSignedUrl(job.storage_path, 3600);
      if (signError || !signed?.signedUrl) {
        await db.from("malware_scan_jobs").update({ status: "queued", last_error: "Could not create private download URL" }).eq("id", job.job_id);
        throw signError ?? new Error("Could not create private download URL");
      }
      return json({ job: { job_id: job.job_id, product_id: job.product_id, download_url: signed.signedUrl, file_name: job.storage_path.split("/").pop() } });
    }

    if (body.action === "complete") {
      const { job_id, product_id, result, error_message } = body;
      if (typeof job_id !== "string" || typeof product_id !== "string") return json({ error: "job_id and product_id are required" }, 400);
      const { data: job, error: jobError } = await db.from("malware_scan_jobs")
        .select("id,product_id,status,claimed_at").eq("id", job_id).maybeSingle();
      if (jobError) throw jobError;
      if (!job || job.product_id !== product_id || job.status !== "processing" ||
          !job.claimed_at || Date.now() - new Date(job.claimed_at).getTime() > 30 * 60 * 1000) {
        return json({ error: "Job is not currently leased to a worker" }, 409);
      }
      if (typeof error_message === "string" && error_message.length) {
        await db.from("products").update({ scan_status: "error" }).eq("id", product_id);
        await db.from("malware_scan_jobs").update({ status: "failed", last_error: error_message.slice(0, 500), completed_at: new Date().toISOString() }).eq("id", job_id);
        return json({ ok: true, scan_status: "error" });
      }
      if (!result || typeof result.clean !== "boolean" ||
          typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(result.sha256) ||
          !Number.isSafeInteger(result.size_bytes) || result.size_bytes < 1 || result.size_bytes > 524288000 ||
          typeof result.detected_mime !== "string" || typeof result.engine !== "string") {
        return json({ error: "Invalid scan result" }, 400);
      }
      const allowed = ["application/zip", "application/pdf", "application/vnd.android.package-archive"];
      const mimeOkay = allowed.includes(result.detected_mime);
      const scanStatus = result.clean && mimeOkay ? "clean" : result.clean ? "unsupported" : "infected";
      const update = await db.from("products").update({
        scan_status: scanStatus, file_sha256: result.sha256.toLowerCase(),
        file_size_bytes: result.size_bytes, detected_mime: result.detected_mime,
        scan_provider: String(result.engine).slice(0, 80), scanned_at: new Date().toISOString()
      }).eq("id", product_id);
      if (update.error) throw update.error;
      await db.from("malware_scan_jobs").update({
        status: "completed", completed_at: new Date().toISOString(), last_error: null
      }).eq("id", job_id);
      return json({ ok: true, scan_status: scanStatus });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Worker request failed" }, 500);
  }
});
