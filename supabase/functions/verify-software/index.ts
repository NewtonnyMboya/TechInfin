import { admin, userClient, cors, json } from "../_shared/clients.ts";
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const auth = await userClient(req).auth.getUser();
    if (auth.error || !auth.data.user) return json({ error: "Sign in required" }, 401);
    const { product_id } = await req.json();
    if (typeof product_id !== "string") return json({ error: "product_id required" }, 400);
    const db = admin(), uid = auth.data.user.id;
    const { data: product, error } = await db.from("products").select("id,seller_id,storage_path,status").eq("id", product_id).maybeSingle();
    if (error) throw error;
    if (!product || !product.storage_path) return json({ error: "Uploaded product file not found" }, 404);
    const { data: profile } = await db.from("seller_profiles").select("status").eq("user_id", uid).maybeSingle();
    const { data: account } = await db.from("profiles").select("role").eq("id", uid).maybeSingle();
    const isAdmin = account?.role === "admin";
    if (!isAdmin && (product.seller_id !== uid || profile?.status !== "approved")) return json({ error: "Only the owner-approved seller or an administrator may request verification" }, 403);
    if (!isAdmin && !product.storage_path.startsWith(uid + "/")) return json({ error: "File path does not belong to this seller" }, 403);
    if (product.status === "published") return json({ error: "Published products cannot be rescanned through this endpoint" }, 409);
    const { data: existing, error: readError } = await db.from("malware_scan_jobs").select("id,status").eq("product_id", product_id).maybeSingle();
    if (readError) throw readError;
    if (existing && ["queued", "processing"].includes(existing.status)) return json({ product_id, scan_status: "scanning", message: "A malware scan is already queued or running." }, 202);
    const { error: queueError } = await db.from("malware_scan_jobs").upsert({ product_id, status: "queued", attempts: 0, last_error: null, claimed_at: null, completed_at: null, created_at: new Date().toISOString() }, { onConflict: "product_id" });
    if (queueError) throw queueError;
    const { error: updateError } = await db.from("products").update({ scan_status: "scanning" }).eq("id", product_id);
    if (updateError) throw updateError;
    return json({ product_id, scan_status: "scanning", message: "File queued for asynchronous ClamAV scanning. It remains private until a clean result and administrator approval." }, 202);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "File verification failed" }, 400);
  }
});