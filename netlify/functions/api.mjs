/* ============================================================
   Нууц Санта — API (Netlify Functions v2 + Netlify Blobs)

   Түлхүүрүүд (store: "nuuts-santa"):
     g/{gid}/meta            → бүлгийн мэдээлэл (adminKey-тай)
     g/{gid}/p/{token}       → оролцогч (token = хувийн нууц линк)
     g/{gid}/t/{recipientId} → Санта ↔ хүлээн авагчийн нэрээ нууцалсан чат

   Хэрэв "environment has not been configured" алдаа гарвал Netlify дээр
   NETLIFY_SITE_ID ба NETLIFY_BLOBS_TOKEN орчны хувьсагчийг тохируулна.
   ============================================================ */
import { getStore } from "@netlify/blobs";

function store() {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN;
  if (siteID && token) return getStore({ name: "nuuts-santa", siteID, token, consistency: "strong" });
  return getStore({ name: "nuuts-santa", consistency: "strong" });
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (msg, status = 400) => json({ error: msg }, status);

const rid = (n = 10) => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => a[b % a.length]).join("");
};
/* PIN-ийг шууд хадгалахгүй, бүлгийн ID-тай хольж hash хийнэ */
async function hashPin(gid, pin) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ns:${gid}:${pin}`));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
const cleanPin = (p) => { const d = String(p ?? "").replace(/\D/g, ""); return d.length >= 4 && d.length <= 8 ? d : null; };
/* Буруу PIN-ийг хязгаарлах: нэг бүлэгт цагт 10 удаа */
/* Буруу оролдлогын хязгаар: хүн тус бүрээр (нэрээр) тусад нь тоолно, бүлгийн meta-д бичихгүй.
   Өмнө нь бүлэг даяар нэг тоолуур meta дотор байсан тул 10 хүн буруу оролдоход бүх хүн түгжигдэж,
   бас хуучин meta-г буцааж бичээд админы тохиргоог (жишээ нь эсрэг хүйс) дарж болдог байсан. */
const lockKey = (gid, who) => `g/${gid}/fails/${encodeURIComponent(who || "-").slice(0, 120)}`;
async function checkLock(s, gid, who) {
  const f = await s.get(lockKey(gid, who), { type: "json" }).catch(() => null);
  return !f || Date.now() - f.at > 3600e3 || f.n < 10;
}
async function addFail(s, gid, who) {
  const k = lockKey(gid, who);
  const f = await s.get(k, { type: "json" }).catch(() => null);
  await s.setJSON(k, f && Date.now() - f.at <= 3600e3 ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() });
}
/* Нэрийг харьцуулахдаа том жижиг үсэг, зай, цэг, таслал, зураасыг үл тооцно: "Намуунцэцэг.Т" = "намуунцэцэг т" */
const normName = (x) => String(x || "").toLowerCase().replace(/[\s.,·'"`’\-_]+/g, "");
const clean = (s, max = 200) => String(s ?? "").replace(/[<>]/g, "").trim().slice(0, max);

/* Олон blob зэрэг уншихад "fetch failed" гардаг тул зэрэг уншилтыг хязгаарлаж, алдаа гарвал дахин оролдоно */
async function getRetry(s, key, tries = 3) {
  for (let i = 0; ; i++) {
    try { return await s.get(key, { type: "json" }); }
    catch (e) { if (i >= tries - 1) throw e; await new Promise((r) => setTimeout(r, 250 * (i + 1))); }
  }
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
async function getMeta(s, gid) {
  if (!gid || !/^[a-z0-9]{4,20}$/.test(gid)) return null;
  return s.get(`g/${gid}/meta`, { type: "json" });
}
async function listParticipants(s, gid) {
  const { blobs } = await s.list({ prefix: `g/${gid}/p/` });
  const all = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return all.filter(Boolean).sort((a, b) => a.joinedAt - b.joinedAt);
}
async function getMe(s, gid, token) {
  if (!token || !/^[a-z0-9]{10,40}$/.test(token)) return null;
  return s.get(`g/${gid}/p/${token}`, { type: "json" });
}
/* ---------- Олон өдрийн горим ----------
   Санта бүх хугацаанд НЭГ хүндээ өдөр бүр жижиг бэлэг өгнө. Сүүлийн өдөр (байгууллагын
   шинэ жил дээр) бүгд ил болж, хүлээн авагч өөрийн Сантад ТОМ бэлэг буцааж өгнө. */
const DEFAULT_THEMES = [
  "🍫 Амттан", "❤️ Улаан өнгөтэй зүйл", "☕ Өглөөний кофе эсвэл цай", "✍️ Гараар хийсэн зүйл",
  "🌸 Цэцэг эсвэл ургамал", "😂 Инээдтэй бэлэг", "🧦 Дулаан зүйл", "💌 Урам өгөх захидал",
  "🐱 Хөөрхөн амьтантай зүйл", "🍊 Жимс", "🎵 Дуртай дуу эсвэл playlist", "✨ Гялалзсан зүйл",
];
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
function dayList(m) {
  if (!m.multiDay || !isDate(m.startDate) || !isDate(m.endDate)) return [];
  const out = [];
  const d = new Date(m.startDate + "T00:00:00Z"), end = new Date(m.endDate + "T00:00:00Z");
  while (d <= end && out.length < 60) {
    const wd = d.getUTCDay();
    if (!(m.workdaysOnly && (wd === 0 || wd === 6))) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
function applyMultiDay(m, b) {
  if (b.multiDay !== undefined) m.multiDay = !!b.multiDay;
  if (b.startDate !== undefined) m.startDate = isDate(b.startDate) ? b.startDate : "";
  if (b.endDate !== undefined) m.endDate = isDate(b.endDate) ? b.endDate : "";
  if (b.workdaysOnly !== undefined) m.workdaysOnly = !!b.workdaysOnly;
  if (b.dailyBudget !== undefined) m.dailyBudget = Math.max(0, Math.min(1000000, Number(b.dailyBudget) || 0));
  if (Array.isArray(b.themes)) m.themes = b.themes.map((t) => clean(t, 60)).filter(Boolean).slice(0, 60);
  if (!m.themes || !m.themes.length) m.themes = [...DEFAULT_THEMES];
  if (m.multiDay && m.startDate && m.endDate && m.startDate > m.endDate) throw new Error("Эхлэх өдөр дуусах өдрөөс өмнө байх ёстой");
}
const publicGroup = (m, count, names) => ({
  id: m.id, name: m.name, mode: m.mode, budget: m.budget, date: m.date, note: m.note,
  drawn: !!m.drawnAt, count, names, crossGender: !!m.crossGender,
  multiDay: !!m.multiDay, startDate: m.startDate || "", endDate: m.endDate || "", workdaysOnly: !!m.workdaysOnly,
  dailyBudget: m.dailyBudget || 0, themes: m.themes || DEFAULT_THEMES, days: dayList(m), revealed: !!m.revealedAt,
});
const cleanWish = (w = {}) => ({
  items: (Array.isArray(w.items) ? w.items : []).slice(0, 6).map((i) => ({
    text: clean(i.text, 120), url: clean(i.url, 300), img: clean(i.img, 300), price: Number(i.price) || 0, brand: clean(i.brand, 30),
  })).filter((i) => i.text),
  likes: clean(w.likes, 300), dislikes: clean(w.dislikes, 300), size: clean(w.size, 100),
});
/* Хүйс: "m" эрэгтэй, "f" эмэгтэй, "" тодорхойгүй. Excel-ээс хуулсан үгийг ч таньна. */
function cleanGender(g) {
  const v = String(g || "").trim().toLowerCase();
  if (["m", "male", "man", "эр", "эрэгтэй", "э", "👨"].includes(v)) return "m";
  if (["f", "female", "woman", "эм", "эмэгтэй", "👩"].includes(v)) return "f";
  return "";
}
async function newParticipant(s, gid, { name, dept, wish, pin, gender }, byAdmin = false) {
  const p = {
    id: rid(8), token: rid(16), name: clean(name, 40), dept: clean(dept, 40), gender: cleanGender(gender), byAdmin,
    wish: cleanWish(wish), joinedAt: Date.now(), assignedTo: null, seenAt: null, gave: {}, guess: null,
  };
  if (!p.name) throw new Error("Нэрээ бичнэ үү");
  const cp = cleanPin(pin);
  if (pin && !cp) throw new Error("PIN 4–8 оронтой тоо байна");
  if (cp) p.pinHash = await hashPin(gid, cp);
  await s.setJSON(`g/${gid}/p/${p.token}`, p);
  return p;
}


/* Сугалааны дараа зарим хүн хүлээн авагчгүй болсон бол (жишээ нь хүсэл хадгалах үед давхар
   бичигдэж assignedTo арилсан) хэнд ч оноогдоогүй хүмүүстэй нь холбож засна. */
async function healDraw(s, gid, m, ps) {
  if (!m?.drawnAt) return 0;
  const ids = new Set(ps.map((p) => p.id));
  const missing = ps.filter((p) => !p.assignedTo || !ids.has(p.assignedTo));
  if (!missing.length) return 0;
  const taken = new Set(ps.filter((p) => p.assignedTo && ids.has(p.assignedTo)).map((p) => p.assignedTo));
  const free = ps.filter((p) => !taken.has(p.id));
  if (free.length !== missing.length) return 0;
  for (let tries = 0; tries < 200; tries++) {
    const order = [...free].sort(() => Math.random() - 0.5);
    if (missing.every((g, i) => g.id !== order[i].id)) {
      for (let i = 0; i < missing.length; i++) {
        const fresh = (await s.get(`g/${gid}/p/${missing[i].token}`, { type: "json" })) || missing[i];
        fresh.assignedTo = order[i].id; missing[i].assignedTo = order[i].id;
        await s.setJSON(`g/${gid}/p/${fresh.token}`, fresh);
      }
      return missing.length;
    }
  }
  return 0;
}
const ownerOk = (b) => process.env.ADMIN_PIN && String(b.pin || "") === process.env.ADMIN_PIN;

/* Сугалаа: хүн бүр нэг хүнд бэлэг өгч, нэг хүнээс авна. Өөрийгөө, хориглосон хосыг,
   (сонгосон бол) нэг хэлтсийнхнийг сугалахгүй. Санамсаргүй сэлгэлтийг олон удаа оролдоно. */
function draw(people, exclusions, sameDeptBlocked, crossGender) {
  const blocked = new Set();
  for (const [a, b] of exclusions) { blocked.add(a + ">" + b); blocked.add(b + ">" + a); }
  const ok = (g, r) => g.id !== r.id && !blocked.has(g.id + ">" + r.id) &&
    !(sameDeptBlocked && g.dept && r.dept && g.dept.toLowerCase() === r.dept.toLowerCase());
  const rnd = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  for (let attempt = 0; attempt < 5000; attempt++) {
    const order = crossGender ? genderCycle(people, rnd, shuffle) : shuffle([...people]);
    // Нэг том тойрог: order[i] → order[i+1] (хоёр хүн бие биеэ сугалахаас сэргийлнэ)
    let good = true;
    for (let i = 0; i < order.length; i++) {
      if (!ok(order[i], order[(i + 1) % order.length])) { good = false; break; }
    }
    if (good) return order.map((g, i) => [g, order[(i + 1) % order.length]]);
  }
  return null;
}

/* Эсрэг хүйсийн сугалаа: тойргийг эрэгтэй, эмэгтэй ээлжлэн байрлуулна. Тоо тэнцүү бол хүн бүр
   эсрэг хүйсээ сугална. Тэнцүү биш бол олонх талын илүү гарсан хүмүүс (|Э−Эм| хүн) л өөрийн
   хүйсийнхнийг сугална — үүнээс цөөн байх боломжгүй. */
function genderCycle(people, rnd, shuffle) {
  const men = shuffle(people.filter((p) => p.gender === "m"));
  const women = shuffle(people.filter((p) => p.gender === "f"));
  const [big, small] = men.length >= women.length ? [men, women] : [women, men];
  // big-ийг small.length бүлэгт (бүр нь ≥1) санамсаргүй хуваана
  const n = small.length, cuts = new Set();
  while (cuts.size < n - 1) cuts.add(1 + rnd(big.length - 1));
  const idx = [0, ...[...cuts].sort((a, b) => a - b), big.length];
  const order = [];
  for (let k = 0; k < n; k++) { order.push(...big.slice(idx[k], idx[k + 1])); order.push(small[k]); }
  return order;
}


/* Зөвхөн түүнд / CuteCups-ын барааг zuvhuntuund.com-оос шууд авна (нуусан, дууссаныг хасна).
   zt-site-ын products-api.js-тэй адил: data.js (үндсэн) + admin-ы overrides + шинэ бараа. */
const ZT = "https://zuvhuntuund.com";
async function ztGifts(s) {
  const cached = await s.get("cache/zt-gifts", { type: "json" });
  if (cached && Date.now() - cached.at < 30 * 60e3) return cached.items;
  try {
    const ctl = AbortSignal.timeout(8000);
    const [src, data] = await Promise.all([
      fetch(`${ZT}/assets/data.js`, { signal: ctl }).then((r) => { if (!r.ok) throw new Error("data.js " + r.status); return r.text(); }),
      fetch(`${ZT}/api/products`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "list" }), signal: ctl })
        .then((r) => { if (!r.ok) throw new Error("products " + r.status); return r.json(); }),
    ]);
    const start = src.indexOf("const PRODUCTS = ");
    const base = JSON.parse(src.slice(start + 17, src.indexOf("\n];", start) + 2));
    const ov = data.overrides || {};
    const all = [...base.map((p) => ({ ...p, ...(ov[String(p.id)] || {}) })), ...(data.products || [])];
    const items = all
      .filter((p) => !p.hidden && !p.soldOut && p.price > 0 && p.name)
      .map((p) => ({
        brand: p.category === "cup" ? "CuteCups" : "Зөвхөн түүнд",
        name: String(p.name).trim(), price: p.price, img: p.image || "",
        url: `${ZT}/product.html?id=${p.id}`, cat: p.category || "extra",
      }));
    if (items.length < 10) throw new Error("хэт цөөн бараа");
    await s.setJSON("cache/zt-gifts", { at: Date.now(), items });
    return items;
  } catch (e) {
    return cached ? cached.items : null; // алдаа гарвал хуучин кэш, байхгүй бол null (client gifts.json-оо ашиглана)
  }
}

export default async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  let b;
  try { b = await req.json(); } catch { return fail("Буруу хүсэлт"); }
  const s = store();
  const gid = clean(b.gid, 20).toLowerCase();

  try {
    switch (b.action) {
      /* ---------- Бүлэг үүсгэх ---------- */
      case "create": {
        const name = clean(b.name, 60);
        if (!name) return fail("Бүлгийн нэрээ бичнэ үү");
        const adminPin = cleanPin(b.adminPin);
        if (!adminPin) return fail("Админ PIN 4–8 оронтой тоо байх ёстой");
        const meta = {
          id: rid(6), adminKey: rid(16), name,
          mode: b.mode === "company" ? "company" : "friends",
          budget: Math.max(0, Math.min(10000000, Number(b.budget) || 0)),
          date: clean(b.date, 20), note: clean(b.note, 300),
          sameDeptBlocked: !!b.sameDeptBlocked, crossGender: !!b.crossGender, exclusions: [],
          createdAt: Date.now(), drawnAt: null, revealedAt: null,
        };
        applyMultiDay(meta, b);
        meta.adminPinHash = await hashPin(meta.id, adminPin);
        await s.setJSON(`g/${meta.id}/meta`, meta);
        let me = null;
        if (b.joinAsMember && clean(b.organizerName, 40)) {
          if (meta.crossGender && !cleanGender(b.organizerGender)) return fail("Хүйсээ сонгоно уу");
          me = await newParticipant(s, meta.id, { name: b.organizerName, dept: b.organizerDept, gender: b.organizerGender, pin: adminPin });
          meta.organizerPid = me.id;   // зохион байгуулагч өөрөө аль оролцогч болохыг хадгална
          await s.setJSON(`g/${meta.id}/meta`, meta);
        }
        return json({ gid: meta.id, adminKey: meta.adminKey, token: me?.token || null });
      }

      /* ---------- Нийтэд нээлттэй: нэгдэх хуудас ---------- */
      case "group": {
        const m = await getMeta(s, gid);
        if (!m) return fail("Бүлэг олдсонгүй", 404);
        const ps = await listParticipants(s, gid);
        return json(publicGroup(m, ps.length, ps.map((p) => p.name)));
      }

      case "join": {
        const m = await getMeta(s, gid);
        if (!m) return fail("Бүлэг олдсонгүй", 404);
        if (m.drawnAt) return fail("Сугалаа аль хэдийн татагдсан тул шинээр нэгдэх боломжгүй");
        const ps = await listParticipants(s, gid);
        if (ps.length >= 300) return fail("Бүлэг дүүрсэн байна");
        const nm = clean(b.name, 40).toLowerCase();
        if (ps.some((p) => p.name.toLowerCase() === nm)) return fail("Ийм нэртэй хүн аль хэдийн нэгдсэн байна. Овгийн эхний үсгээ нэмээрэй.");
        if (m.crossGender && !cleanGender(b.gender)) return fail("Хүйсээ сонгоно уу");
        const p = await newParticipant(s, gid, b);
        return json({ token: p.token });
      }

      /* ---------- Оролцогчийн хувийн хуудас ---------- */
      case "me": {
        const m = await getMeta(s, gid);
        const me = m && (await getMe(s, gid, b.token));
        if (!me) return fail("Линк буруу байна", 404);
        let recipient = null, santaThread = [], myThread = [], multi = null;
        if (m.drawnAt) {
          const all = await listParticipants(s, gid);
          if (!me.assignedTo || !all.some((p) => p.id === me.assignedTo)) {
            me.assignedTo = null;
            if (await healDraw(s, gid, m, all)) Object.assign(me, all.find((p) => p.id === me.id) || {});
          }
        }
        if (m.drawnAt && me.assignedTo) {
          const ps = await listParticipants(s, gid);
          const r = ps.find((p) => p.id === me.assignedTo);
          if (r) recipient = { name: r.name, dept: r.dept, wish: r.wish };
          if (m.multiDay) {
            const santa = ps.find((p) => p.assignedTo === me.id);
            multi = {
              myGave: me.gave || {},                 // би Сантагийн хувьд аль өдрүүдэд өгсөн
              received: santa?.gave || {},           // миний Санта аль өдрүүдэд өгсөн (хэн болох нь нууц)
              myGuess: me.guess || null,
              others: ps.filter((p) => p.id !== me.id).map((p) => ({ id: p.id, name: p.name })),
            };
            if (m.revealedAt && santa) {
              multi.mySanta = { name: santa.name, dept: santa.dept, wish: santa.wish };
              multi.guessedRight = me.guess === santa.id;
              multi.leaderboard = ps.filter((p) => p.guess && ps.find((x) => x.assignedTo === p.id)?.id === p.guess).map((p) => p.name);
            }
          }
          if (!me.seenAt) { me.seenAt = Date.now(); await s.setJSON(`g/${gid}/p/${me.token}`, me); }
          santaThread = (await s.get(`g/${gid}/t/${me.assignedTo}`, { type: "json" })) || [];
          myThread = (await s.get(`g/${gid}/t/${me.id}`, { type: "json" })) || [];
        }
        return json({
          group: publicGroup(m, 0, []),
          me: { name: me.name, dept: me.dept, wish: me.wish },
          recipient, santaThread, myThread, multi,
        });
      }

      case "wish": {
        const m = await getMeta(s, gid);
        const me = m && (await getMe(s, gid, b.token));
        if (!me) return fail("Линк буруу байна", 404);
        me.wish = cleanWish(b.wish);
        const cur = (await getMe(s, gid, b.token)) || me;
        await s.setJSON(`g/${gid}/p/${me.token}`, { ...cur, wish: me.wish });
        return json({ ok: true });
      }

      /* Нэрээ нууцалсан чат: to="recipient" → Санта өөрийн хүлээн авагч руу бичнэ;
         to="santa" → хүлээн авагч өөрийн Сантад хариулна. */
      case "msg": {
        const m = await getMeta(s, gid);
        const me = m && (await getMe(s, gid, b.token));
        if (!me || !m.drawnAt) return fail("Линк буруу байна", 404);
        const text = clean(b.text, 400);
        if (!text) return fail("Хоосон мессеж");
        const threadId = b.to === "recipient" ? me.assignedTo : me.id;
        const from = b.to === "recipient" ? "santa" : "me";
        const key = `g/${gid}/t/${threadId}`;
        const t = (await s.get(key, { type: "json" })) || [];
        if (t.length >= 200) return fail("Мессежийн хязгаарт хүрсэн");
        t.push({ from, text, kind: b.kind === "hint" ? "hint" : "msg", at: Date.now() });
        await s.setJSON(key, t);
        return json({ ok: true, thread: t });
      }

      /* ---------- Линк сэргээх ---------- */
      case "recoverAdmin":
      case "recoverMe": {
        const m = await getMeta(s, gid);
        if (!m) return fail("Ийм кодтой бүлэг олдсонгүй", 404);
        const who = b.action === "recoverAdmin" ? "__admin" : normName(b.name);
        if (!(await checkLock(s, gid, who))) return fail("Хэт олон удаа буруу оролдлоо. 1 цагийн дараа дахин оролдоно уу.", 429);
        const pin = cleanPin(b.pin);
        const h = pin ? await hashPin(gid, pin) : "-";
        if (b.action === "recoverAdmin") {
          if (!m.adminPinHash) return fail("Энэ бүлэгт PIN тохируулаагүй байна");
          if (h !== m.adminPinHash) { await addFail(s, gid, who); return fail("PIN буруу байна"); }
          return json({ adminKey: m.adminKey, name: m.name });
        }
        if (!who) return fail("Нэрээ бичнэ үү");
        const ps = await listParticipants(s, gid);
        // Нэр яг таарвал тэр, үгүй бол эхлэл нь таарах хүмүүсээс PIN нь таарсныг нь авна ("Намуунцэцэг" ↔ "Намуунцэцэг.Т")
        let cands = ps.filter((x) => normName(x.name) === who);
        if (!cands.length && who.length >= 3) cands = ps.filter((x) => { const n = normName(x.name); return n.startsWith(who) || who.startsWith(n); });
        const p = cands.find((x) => x.pinHash && x.pinHash === h);
        if (!p) {
          await addFail(s, gid, who);
          if (cands.length && cands.every((x) => !x.pinHash)) return fail("Таныг зохион байгуулагч нэмсэн тул PIN байхгүй. Хувийн линкээ зохион байгуулагчаасаа аваарай.");
          return fail(cands.length ? "PIN буруу байна." : "Ийм нэртэй оролцогч олдсонгүй. Нэгдэхдээ бичсэн нэрээ яг бичнэ үү.");
        }
        return json({ token: p.token, name: m.name });
      }

      case "gave": {
        const m = await getMeta(s, gid);
        const me = m && (await getMe(s, gid, b.token));
        if (!me || !m.drawnAt || !m.multiDay) return fail("Линк буруу байна", 404);
        if (!dayList(m).includes(b.day)) return fail("Энэ өдөр хугацаанд багтахгүй");
        me.gave = me.gave || {};
        if (b.value) me.gave[b.day] = Date.now(); else delete me.gave[b.day];
        await s.setJSON(`g/${gid}/p/${me.token}`, me);
        return json({ ok: true, gave: me.gave });
      }

      case "guess": {
        const m = await getMeta(s, gid);
        const me = m && (await getMe(s, gid, b.token));
        if (!me || !m.drawnAt || !m.multiDay) return fail("Линк буруу байна", 404);
        if (m.revealedAt) return fail("Аль хэдийн ил болсон");
        me.guess = b.pid && b.pid !== me.id ? clean(b.pid, 20) : null;
        await s.setJSON(`g/${gid}/p/${me.token}`, me);
        return json({ ok: true });
      }

      /* ---------- Зохион байгуулагч ---------- */
      case "admin":
      case "bulkAdd":
      case "remove":
      case "settings":
      case "draw":
      case "undraw":
      case "reveal":
      case "unreveal":
      case "setGender": {
        const m = await getMeta(s, gid);
        if (!m || !b.adminKey || b.adminKey !== m.adminKey) return fail("Админ линк буруу байна", 403);
        let ps = await listParticipants(s, gid);

        if (b.action === "bulkAdd") {
          if (m.drawnAt) return fail("Сугалааны дараа хүн нэмэх боломжгүй");
          const lines = String(b.text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 300);
          const existing = new Set(ps.map((p) => p.name.toLowerCase()));
          for (const line of lines) {
            const [name, ...rest] = line.split(/\t|,|;/).map((x) => x.trim());
            if (!name || existing.has(name.toLowerCase())) continue;
            existing.add(name.toLowerCase());
            // Хүйсийг аль ч баганаас таньна, бусад нь хэлтэс
            const gender = rest.map(cleanGender).find(Boolean) || "";
            const dept = rest.find((x) => x && !cleanGender(x)) || "";
            await newParticipant(s, gid, { name, dept, gender }, true);
          }
          ps = await listParticipants(s, gid);
        }
        if (b.action === "remove") {
          if (m.drawnAt) return fail("Сугалааны дараа хүн хасах боломжгүй. Эхлээд сугалааг цуцална уу.");
          const p = ps.find((x) => x.id === b.pid);
          if (p) await s.delete(`g/${gid}/p/${p.token}`);
          m.exclusions = m.exclusions.filter(([a, c]) => a !== b.pid && c !== b.pid);
          await s.setJSON(`g/${gid}/meta`, m);
          ps = ps.filter((x) => x.id !== b.pid);
        }
        if (b.action === "setGender") {
          if (m.drawnAt) return fail("Сугалааны дараа өөрчлөх боломжгүй");
          const p = ps.find((x) => x.id === b.pid);
          if (p) { p.gender = cleanGender(b.gender); await s.setJSON(`g/${gid}/p/${p.token}`, p); }
        }
        if (b.action === "settings") {
          if (b.name !== undefined) m.name = clean(b.name, 60) || m.name;
          if (b.budget !== undefined) m.budget = Math.max(0, Number(b.budget) || 0);
          if (b.date !== undefined) m.date = clean(b.date, 20);
          if (b.note !== undefined) m.note = clean(b.note, 300);
          if (b.sameDeptBlocked !== undefined) m.sameDeptBlocked = !!b.sameDeptBlocked;
          if (b.crossGender !== undefined) m.crossGender = !!b.crossGender;
          applyMultiDay(m, b);
          if (Array.isArray(b.exclusions)) {
            const ids = new Set(ps.map((p) => p.id));
            m.exclusions = b.exclusions.filter((e) => Array.isArray(e) && ids.has(e[0]) && ids.has(e[1]) && e[0] !== e[1]).slice(0, 200);
          }
          await s.setJSON(`g/${gid}/meta`, m);
        }
        if (b.action === "draw") {
          if (m.drawnAt) return fail("Сугалаа аль хэдийн татагдсан");
          if (ps.length < 3) return fail("Дор хаяж 3 хүн хэрэгтэй");
          if (m.crossGender) {
            const none = ps.filter((p) => !p.gender);
            if (none.length) return fail(`Эсрэг хүйсийн сугалаанд бүх хүний хүйс хэрэгтэй. Хүйс тодорхойгүй: ${none.slice(0, 5).map((p) => p.name).join(", ")}${none.length > 5 ? ` гэх мэт ${none.length} хүн` : ""}`);
            if (!ps.some((p) => p.gender === "m") || !ps.some((p) => p.gender === "f")) return fail("Эсрэг хүйсийн сугалаанд эрэгтэй, эмэгтэй хоёулаа байх ёстой");
          }
          const pairs = draw(ps, m.exclusions, m.sameDeptBlocked, m.crossGender);
          if (!pairs) return fail("Хориглолт хэт олон байгаа тул сугалаа таарсангүй. Хэлтсийн хориглолтыг эсвэл зарим хосыг хасаад дахин оролдоно уу.");
          await Promise.all(pairs.map(([g, r]) => s.setJSON(`g/${gid}/p/${g.token}`, { ...g, assignedTo: r.id, seenAt: null })));
          m.drawnAt = Date.now();
          await s.setJSON(`g/${gid}/meta`, m);
          ps = await listParticipants(s, gid);
          if (await healDraw(s, gid, m, ps)) ps = await listParticipants(s, gid);
        }
        if (b.action === "undraw") {
          await Promise.all(ps.map((p) => s.setJSON(`g/${gid}/p/${p.token}`, { ...p, assignedTo: null, seenAt: null, gave: {}, guess: null })));
          const { blobs } = await s.list({ prefix: `g/${gid}/t/` });
          await Promise.all(blobs.map((x) => s.delete(x.key)));
          m.drawnAt = null; m.revealedAt = null;
          await s.setJSON(`g/${gid}/meta`, m);
          ps = await listParticipants(s, gid);
        }
        if (b.action === "reveal" || b.action === "unreveal") {
          if (!m.drawnAt) return fail("Эхлээд сугалаа татна уу");
          m.revealedAt = b.action === "reveal" ? Date.now() : null;
          await s.setJSON(`g/${gid}/meta`, m);
        }
        const today = isDate(b.today) ? b.today : null;
        // Админ хэн хэнийг сугалсныг ХАРАХГҮЙ — зөвхөн линк, харсан эсэх
        return json({
          // Зохион байгуулагчийн өөрийн хувийн хуудас. Хуучин бүлэгт organizerPid байхгүй тул бүлэг үүсэх үед
          // (3 сек дотор) өөрөө нэгдсэн хүнийг зохион байгуулагч гэж үзнэ.
          organizerToken: (ps.find((p) => p.id === m.organizerPid)
            || ps.find((p) => !m.organizerPid && !p.byAdmin && Math.abs((p.joinedAt || 0) - (m.createdAt || 0)) < 3e3))?.token || null,
          group: { ...publicGroup(m, ps.length, []), sameDeptBlocked: m.sameDeptBlocked, exclusions: m.exclusions,
            // Сугалааны бүрэн бүтэн байдлын шалгалт (хэн хэнийг сугалсныг ил гаргахгүй):
            // хүн бүр яг 1 хүнд өгч, яг 1 хүнээс авах ёстой, өөрийгөө сугалаагүй байх ёстой.
            integrity: m.drawnAt ? (() => { const ids = new Set(ps.map((p) => p.id)), recv = {};
              let noTarget = 0, self = 0; ps.forEach((p) => { if (!p.assignedTo || !ids.has(p.assignedTo)) noTarget++; else { if (p.assignedTo === p.id) self++; recv[p.assignedTo] = (recv[p.assignedTo] || 0) + 1; } });
              const noSanta = ps.filter((p) => !recv[p.id]).length, dup = Object.values(recv).filter((n) => n > 1).length;
              return { total: ps.length, noTarget, noSanta, dup, self, ok: !noTarget && !noSanta && !dup && !self }; })() : null,
            genderStats: m.drawnAt ? (() => { const by = Object.fromEntries(ps.map((p) => [p.id, p.gender || ""])); let cross = 0, same = 0, unknown = 0;
              ps.forEach((p) => { const a = p.gender, r = by[p.assignedTo]; if (!a || !r) unknown++; else if (a === r) same++; else cross++; }); return { cross, same, unknown }; })() : null },
          participants: ps.map((p) => ({
            id: p.id, name: p.name, dept: p.dept, gender: p.gender || "",
            // Өөрөө нэгдсэн хүний линкийг админд харуулахгүй (нууцлал). Админ нэмсэн хүний линкийг тарааж өгөх ёстой тул харуулна.
            token: p.byAdmin ? p.token : null,
            hasWish: !!(p.wish?.items?.length || p.wish?.likes), seen: !!p.seenAt,
            gaveToday: today ? !!p.gave?.[today] : false, gaveCount: Object.keys(p.gave || {}).length, guessed: !!p.guess,
          })),
        });
      }
      case "gifts": {
        const items = await ztGifts(s);
        return json({ items });
      }
      /* ---------- Сайтын статистик ---------- */
      case "hit":
      case "click": {
        // Улаанбаатарын цагаар өдрийн түлхүүр
        const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
        const key = `stats/${day}`;
        const d = (await s.get(key, { type: "json" })) || {};
        if (b.action === "hit") {
          const kind = ["home", "join", "me", "admin", "recover", "mine"].includes(b.kind) ? b.kind : "other";
          d["v_" + kind] = (d["v_" + kind] || 0) + 1;
          d.views = (d.views || 0) + 1;
          if (b.isNew) d.newVisitors = (d.newVisitors || 0) + 1;
        } else {
          const brand = ["Зөвхөн түүнд", "Meowie", "CuteCups"].includes(b.brand) ? b.brand : "Бусад";
          d["c_" + brand] = (d["c_" + brand] || 0) + 1;
          d.clicks = (d.clicks || 0) + 1;
          // Бараагаар: богино ID (index.html-ийн gid), өдрийн 500 хүртэл төрөл
          const gk = String(b.gift || "");
          if (/^[0-9a-z]{1,8}$/.test(gk)) {
            d.gc ||= {};
            if (d.gc[gk] || Object.keys(d.gc).length < 500) d.gc[gk] = (d.gc[gk] || 0) + 1;
          }
        }
        await s.setJSON(key, d);
        return json({ ok: true });
      }

      /* ---------- Сайт эзэмшигч: бүх бүлэг ---------- */
      case "ownerGroups": {
        if (!ownerOk(b)) return fail("PIN буруу байна", 403);
        const { blobs } = await s.list({ prefix: "g/" });
        const pkeys = {}; const gids = [];
        for (const { key } of blobs) {
          const k = key.split("/");
          if (k[2] === "meta") gids.push(k[1]);
          else if (k[2] === "p") (pkeys[k[1]] ||= []).push(key);
        }
        let failed = 0;
        const groups = await pool(gids, 6, async (g) => {
          try {
            const m = await getRetry(s, `g/${g}/meta`); if (!m) return null;
            const ps = (await pool(pkeys[g] || [], 6, (key) => getRetry(s, key))).filter(Boolean);
            const ids = new Set(ps.map((p) => p.id));
            return {
              id: m.id, name: m.name, mode: m.mode, multiDay: !!m.multiDay, budget: m.budget || 0, created: m.createdAt,
              drawn: !!m.drawnAt, revealed: !!m.revealedAt, people: ps.length,
              seen: ps.filter((p) => p.seenAt).length,
              broken: m.drawnAt ? ps.filter((p) => !p.assignedTo || !ids.has(p.assignedTo)).length : 0,
            };
          } catch { failed++; return null; }
        });
        return json({ failed, groups: groups.filter(Boolean).sort((a, c) => c.created - a.created) });
      }
      case "ownerGroup":
      case "ownerHeal": {
        if (!ownerOk(b)) return fail("PIN буруу байна", 403);
        const m = await getMeta(s, gid);
        if (!m) return fail("Бүлэг олдсонгүй", 404);
        let ps = await listParticipants(s, gid);
        let fixed = 0;
        if (b.action === "ownerHeal") { fixed = await healDraw(s, gid, m, ps); ps = await listParticipants(s, gid); }
        const byId = Object.fromEntries(ps.map((p) => [p.id, p]));
        return json({
          fixed,
          group: { ...publicGroup(m, ps.length, []), adminKey: m.adminKey, created: m.createdAt, drawnAt: m.drawnAt, revealedAt: m.revealedAt, sameDeptBlocked: !!m.sameDeptBlocked },
          people: ps.map((p) => ({
            id: p.id, name: p.name, dept: p.dept, token: p.token, byAdmin: !!p.byAdmin, hasPin: !!p.pinHash,
            joinedAt: p.joinedAt, seenAt: p.seenAt, wishes: p.wish?.items?.length || 0,
            recipient: p.assignedTo ? byId[p.assignedTo]?.name || "⚠️ устсан хүн" : null,
          })),
        });
      }

      case "stats": {
        const pin = process.env.ADMIN_PIN;
        if (!pin) return fail("Netlify дээр ADMIN_PIN орчны хувьсагч тохируулаагүй байна", 500);
        if (String(b.pin || "") !== pin) return fail("PIN буруу байна", 403);
        const { blobs } = await s.list({ prefix: "g/" });
        const byGroup = {};
        for (const { key } of blobs) {
          const [, gidK, kind] = key.split("/");
          const g = (byGroup[gidK] ||= { p: 0, t: 0, meta: false });
          if (kind === "meta") g.meta = true; else if (kind === "p") g.p++; else if (kind === "t") g.t++;
        }
        const gids = Object.keys(byGroup).filter((k) => byGroup[k].meta);
        const metas = (await Promise.all(gids.map((k) => s.get(`g/${k}/meta`, { type: "json" })))).filter(Boolean);
        const dayOf = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
        const groups = metas.map((m) => ({
          name: m.name, mode: m.mode, multiDay: !!m.multiDay, budget: m.budget || 0,
          people: byGroup[m.id].p, chats: byGroup[m.id].t,
          created: m.createdAt, drawn: !!m.drawnAt, revealed: !!m.revealedAt,
        })).sort((a, c) => c.created - a.created);
        const sum = (f) => groups.reduce((n, g) => n + f(g), 0);
        // Сүүлийн 30 хоног
        const days = [];
        for (let i = 29; i >= 0; i--) days.push(dayOf(Date.now() - i * 864e5));
        const st = await Promise.all(days.map((d) => s.get(`stats/${d}`, { type: "json" })));
        const daily = days.map((d, i) => ({
          day: d, groups: groups.filter((g) => dayOf(g.created) === d).length,
          views: st[i]?.views || 0, newVisitors: st[i]?.newVisitors || 0, clicks: st[i]?.clicks || 0,
        }));
        const brands = {};
        const pages = {};
        const giftClicks = {};
        for (const x of st) {
          if (!x) continue;
          for (const [k, v] of Object.entries(x.gc || {})) giftClicks[k] = (giftClicks[k] || 0) + v;
          for (const [k, v] of Object.entries(x)) {
            if (k.startsWith("c_")) brands[k.slice(2)] = (brands[k.slice(2)] || 0) + v;
            if (k.startsWith("v_")) pages[k.slice(2)] = (pages[k.slice(2)] || 0) + v;
          }
        }
        const budgets = groups.map((g) => g.budget).filter((x) => x > 0).sort((a, c) => a - c);
        return json({
          totals: {
            groups: groups.length, people: sum((g) => g.people),
            company: groups.filter((g) => g.mode === "company").length,
            friends: groups.filter((g) => g.mode === "friends").length,
            multiDay: groups.filter((g) => g.multiDay).length,
            drawn: groups.filter((g) => g.drawn).length,
            chats: sum((g) => g.chats),
            avgPeople: groups.length ? Math.round((sum((g) => g.people) / groups.length) * 10) / 10 : 0,
            medianBudget: budgets.length ? budgets[Math.floor(budgets.length / 2)] : 0,
            views30: daily.reduce((n, d) => n + d.views, 0),
            newVisitors30: daily.reduce((n, d) => n + d.newVisitors, 0),
            clicks30: daily.reduce((n, d) => n + d.clicks, 0),
          },
          daily, brands, pages, giftClicks,
          recent: groups.slice(0, 50).map(({ name, mode, multiDay, budget, people, created, drawn, revealed }) => ({ name, mode, multiDay, budget, people, created, drawn, revealed })),
        });
      }

      default:
        return fail("Тодорхойгүй үйлдэл");
    }
  } catch (e) {
    return fail(e.message || "Серверийн алдаа", 500);
  }
};

export const config = { path: "/api" };
