import { getStore } from "@netlify/blobs";
import { createHash, timingSafeEqual } from "node:crypto";

const KEY = "db";
const KEYS = { Income: "income", Expenses: "expenses", Saving: "saving" };
const DEF_ACC = ["Cash", "Bank Mandiri", "Bank BCA", "Dana", "Ovo", "Paylater Shoope", "Paylater Akulaku"];
const empty = () => ({ rev: 0, tx: {}, nb: {}, plan: {}, accounts: DEF_ACC });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const hash = (s) => createHash("sha256").update(String(s)).digest();
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const goodId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) && v !== "__proto__";

function apply(db, op) {
  if (!isObj(op)) return;
  const { coll, id, data } = op;
  if ((coll === "tx" || coll === "nb") && goodId(id)) {
    if (data === null) delete db[coll][id];
    else if (isObj(data)) db[coll][id] = data;
  } else if (coll === "accounts" && Array.isArray(data)) {
    // digabung, supaya rekening baru dari dua HP tidak saling menimpa
    db.accounts = [...new Set([...db.accounts, ...data.map(String)])];
  } else if (coll === "planInit" && /^\d{4}$/.test(id) && isObj(data)) {
    if (!db.plan[id]) db.plan[id] = data;
  } else if (coll === "cat" && /^\d{4}$/.test(id) && Object.hasOwn(KEYS, op.kat)) {
    // satu kategori anggaran saja, bukan seluruh tahun
    const plan = (db.plan[id] ||= { income: [], expenses: [], saving: [] });
    const list = (plan[KEYS[op.kat]] ||= []);
    const i = list.findIndex((c) => c.n === op.old);
    if (data === null) { if (i >= 0) list.splice(i, 1); return; }
    if (!isObj(data) || !data.n) return;
    const same = list.findIndex((c) => c.n === data.n);
    if (i >= 0) list[i] = data; else if (same >= 0) list[same] = data; else list.push(data);
    if (op.old && op.old !== data.n)
      for (const t of Object.values(db.tx))
        if (String(t.y) === id && t.kat === op.kat && t.desc === op.old) t.desc = data.n;
  }
}

export default async (req) => {
  const secret = process.env.RAB_PASSWORD || "";
  if (secret.length < 10) return json({ error: "RAB_PASSWORD belum diatur di Netlify (minimal 10 karakter)." }, 500);
  let given = "";
  try { given = decodeURIComponent(req.headers.get("x-rab-password") || ""); } catch {}
  if (!timingSafeEqual(hash(given), hash(secret))) return json({ error: "Kata sandi salah." }, 401);

  const store = getStore({ name: "rab", consistency: "strong" });
  const read = () => store.getWithMetadata(KEY, { type: "json" });

  if (req.method === "GET") {
    const db = (await read())?.data || empty();
    const since = new URL(req.url).searchParams.get("rev");
    return json(since !== null && Number(since) === db.rev ? { rev: db.rev, same: true } : db);
  }
  if (req.method !== "POST") return json({ error: "Metode tidak didukung." }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: "Data tidak terbaca." }, 400); }
  const r = body?.replace;
  if (r !== undefined && !(isObj(r) && isObj(r.tx) && isObj(r.nb) && isObj(r.plan) && Array.isArray(r.accounts)))
    return json({ error: "Data impor tidak valid." }, 400);
  if (r === undefined && !Array.isArray(body?.ops)) return json({ error: "Tidak ada perubahan." }, 400);

  // Tulis bersyarat: kalau HP lain menyimpan lebih dulu, baca ulang lalu terapkan lagi.
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await read();
    const db = cur?.data || empty();
    if (r !== undefined) Object.assign(db, { tx: r.tx, nb: r.nb, plan: r.plan, accounts: r.accounts });
    else body.ops.forEach((op) => apply(db, op));
    db.rev += 1;
    const { modified } = await store.setJSON(KEY, db, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (modified) return json(db);
    await new Promise((ok) => setTimeout(ok, 40 * (attempt + 1) + Math.random() * 60));
  }
  return json({ error: "Sedang sibuk, coba lagi." }, 503);
};

export const config = {
  path: "/api/data",
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
