// Two-way sync: Firestore `tasks` (creative dashboard) <-> Google Sheet `Contents` (strategic, Apps Script).
//
// Flow
//   Firestore -> Sheet : onTaskWritten trigger POSTs the record to the Apps Script web app.
//   Sheet -> Firestore : Apps Script time trigger POSTs changed rows to the `sheetSync` HTTPS function.
// Loop guard: both sides store a hash of the synced fields (`syncHash` / `sync_hash`).
// A write whose hash equals the stored one is an echo and is ignored.
// Conflicts: the newest updated_at wins.
//
// Shared values (set with `firebase functions:secrets:set`): SYNC_SECRET, APPS_SCRIPT_URL

const crypto = require("crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");

const SYNC_SECRET = defineSecret("SYNC_SECRET");
const APPS_SCRIPT_URL = defineSecret("APPS_SCRIPT_URL");
const REGION = "asia-southeast2";
const SYNCED_PROJECT = "Organic"; // only tasks of this project are mirrored to the sheet

// sheet status <-> creative status
const SHEET_TO_TASK_STATUS = {
  "Drafting": "NOT STARTED",
  "Progress on creative": "START",
  "Final approval": "APPROVAL 2",
  "Done": "DONE",
};
const TASK_TO_SHEET_STATUS = {
  "NOT STARTED": "Drafting",
  "START": "Progress on creative",
  "APPROVAL 1": "Progress on creative",
  "APPROVAL 2": "Final approval",
  "DONE": "Done",
};
const PROGRESS = { "NOT STARTED": 0, "START": 20, "APPROVAL 1": 40, "APPROVAL 2": 60, "DONE": 100 };

// sheet column -> firestore field (id handled separately; updated_at/updated_by are metadata)
const FIELD_MAP = {
  account: "account",
  post_date: "postDate",
  dd_approval: "deadline",
  title: "title",
  format: "type",
  pillar: "pillar",
  gdocs_url: "link",
  asset_url: "resultLink",
  ig_url: "igUrl",
  tiktok_url: "tiktokUrl",
  youtube_url: "youtubeUrl",
};

const str = (v) => (v === null || v === undefined ? "" : String(v).trim());

function toIso(v) {
  if (!v) return "";
  if (typeof v.toDate === "function") return v.toDate().toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

// Hash over the synced content only (never timestamps), so metadata churn cannot cause loops.
// Apps Script uses the identical algorithm (see apps-script/Code.gs).
function hashRecord(rec) {
  const keys = [...Object.keys(FIELD_MAP), "status"].sort();
  const payload = keys.map((k) => `${k}=${str(rec[k])}`).join("\n");
  return crypto.createHash("sha1").update(payload).digest("hex");
}

// Firestore task -> sheet record
function taskToRecord(id, t) {
  const rec = { id };
  for (const [col, field] of Object.entries(FIELD_MAP)) rec[col] = str(t[field]);
  // keep the exact sheet status when it still agrees with the creative status (lossless round trip)
  const raw = str(t.contentStatus);
  rec.status =
    raw && SHEET_TO_TASK_STATUS[raw] === t.status ? raw : TASK_TO_SHEET_STATUS[t.status] || "Drafting";
  rec.updated_at = toIso(t.updatedAt);
  rec.updated_by = str(t.updatedByName || t.pic);
  return rec;
}

// sheet record -> firestore fields (only synced fields; never touches pic/picUid/notes/etc.)
function recordToTaskFields(rec) {
  const out = {};
  for (const [col, field] of Object.entries(FIELD_MAP)) out[field] = str(rec[col]);
  const status = SHEET_TO_TASK_STATUS[str(rec.status)] || "NOT STARTED";
  out.contentStatus = str(rec.status);
  out.status = status;
  out.progress = PROGRESS[status];
  return out;
}

// ---- Firestore -> Sheet -------------------------------------------------------------------
exports.onTaskWritten = onDocumentWritten(
  { document: "tasks/{taskId}", region: REGION, secrets: [SYNC_SECRET, APPS_SCRIPT_URL] },
  async (event) => {
    const after = event.data?.after;
    if (!after?.exists) return; // deletes are not propagated; remove the sheet row manually
    const t = after.data();
    if (t.project !== SYNCED_PROJECT) return;

    const id = event.params.taskId;
    const rec = taskToRecord(id, t);
    const hash = hashRecord(rec);
    if (t.syncHash === hash) return; // echo of a sheet write, or already synced

    const res = await fetch(APPS_SCRIPT_URL.value(), {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ secret: SYNC_SECRET.value(), action: "upsert", record: rec, hash }),
      redirect: "follow",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      throw new Error(`Apps Script upsert failed: ${res.status} ${JSON.stringify(body)}`);
    }

    // Store the hash without touching updatedAt; the re-trigger sees an equal hash and stops.
    await after.ref.update({ syncHash: hash });
  }
);

// ---- Sheet -> Firestore -------------------------------------------------------------------
// Body: { secret, records: [{ id, account, ..., updated_at, updated_by }] }
// Response: { ok, results: [{ id, hash, conflict?, record? }] }
exports.sheetSync = onRequest(
  { region: REGION, secrets: [SYNC_SECRET], maxInstances: 2 },
  async (req, res) => {
    if (req.method !== "POST") return void res.status(405).json({ ok: false });
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { body = {}; }
    }
    const given = Buffer.from(str(body?.secret));
    const want = Buffer.from(SYNC_SECRET.value());
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
      return void res.status(401).json({ ok: false, error: "unauthorized" });
    }
    const records = Array.isArray(body.records) ? body.records.slice(0, 200) : [];
    const db = getFirestore();
    const results = [];

    for (const rec of records) {
      const id = str(rec.id);
      if (!id || id.includes("/")) continue;
      const ref = db.collection("tasks").doc(id);
      const hash = hashRecord(rec);
      const snap = await ref.get();
      const sheetTime = new Date(rec.updated_at || 0).getTime() || 0;

      if (snap.exists) {
        const cur = snap.data();
        const curTime = cur.updatedAt?.toMillis?.() || 0;
        if (cur.syncHash === hash) { results.push({ id, hash }); continue; } // already in sync
        if (curTime > sheetTime) {
          // Firestore is newer: tell the sheet to take the Firestore version.
          const back = taskToRecord(id, cur);
          results.push({ id, hash: hashRecord(back), conflict: true, record: back });
          continue;
        }
        await ref.update({
          ...recordToTaskFields(rec),
          syncHash: hash,
          updatedAt: Timestamp.fromMillis(sheetTime || Date.now()),
          updatedByName: str(rec.updated_by),
        });
      } else {
        const fields = recordToTaskFields(rec);
        await ref.set({
          ...fields,
          project: SYNCED_PROJECT,
          code: `SHEET · ${id.slice(0, 6)}`,
          priority: "MEDIUM",
          workflowState: "DRAFT", // shows as an unassigned draft until a PIC is assigned
          pic: "",
          picUid: "",
          start: fields.deadline || fields.postDate,
          startDate: fields.deadline || fields.postDate,
          notes: "",
          source: "sheet",
          syncHash: hash,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: Timestamp.fromMillis(sheetTime || Date.now()),
          updatedByName: str(rec.updated_by),
        });
      }
      results.push({ id, hash });
    }
    res.json({ ok: true, results });
  }
);

exports._internals = { hashRecord, taskToRecord, recordToTaskFields }; // for tests
