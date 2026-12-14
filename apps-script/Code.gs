/**
 * Creative <-> Strategic sync (Apps Script side).
 * Bound to / opened against the "Content Calendar" spreadsheet, sheet "Contents".
 *
 * Firestore -> Sheet : the Cloud Function `onTaskWritten` POSTs to this web app (doPost).
 * Sheet -> Firestore : syncChangedRows() runs on a 1-minute time trigger and POSTs changed rows
 *                      to the Cloud Function `sheetSync`.
 *
 * Why a time trigger and not onEdit: edits made by your strategic Apps Script app (SpreadsheetApp)
 * do NOT fire onEdit, so we scan for rows whose content hash differs from the `sync_hash` column.
 *
 * Script properties (Project settings > Script properties):
 *   SYNC_SECRET   same value as the Firebase secret SYNC_SECRET
 *   SHEETSYNC_URL URL of the deployed Cloud Function sheetSync
 *
 * If the strategic app already defines doPost(e), do NOT keep two doPost functions: rename this one
 * to handleSheetSyncPost_ and call it from your existing doPost when the JSON body has
 * action === 'upsert' and a `secret` field.
 */

var SHEET_NAME = 'Contents';
var HASH_COL = 'sync_hash';
var RECENT_MS = 5 * 60 * 1000; // an updated_at newer than this is trusted as already bumped by the app
var TEXT_COLS = ['post_date', 'dd_approval', 'updated_at']; // keep these as plain text, like existing rows
var SYNC_KEYS = ['account', 'post_date', 'dd_approval', 'title', 'format', 'pillar',
  'gdocs_url', 'asset_url', 'ig_url', 'tiktok_url', 'youtube_url', 'status'];

// ---- hashing: must match functions/sync.js hashRecord() -------------------------------------
function hashRecord_(rec) {
  var keys = SYNC_KEYS.slice().sort();
  var payload = keys.map(function (k) { return k + '=' + str_(rec[k]); }).join('\n');
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, payload, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function str_(v) { return v === null || v === undefined ? '' : String(v).trim(); }

// ---- sheet helpers --------------------------------------------------------------------------
function getSheet_() {
  var sh = SpreadsheetApp.getActive().getSheetByName(SHEET_NAME);
  if (!sh) throw new Error('Sheet not found: ' + SHEET_NAME);
  return sh;
}
function getHeaders_(sh) {
  var lastCol = sh.getLastColumn();
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(str_);
  if (headers.indexOf(HASH_COL) < 0) {
    sh.getRange(1, lastCol + 1).setValue(HASH_COL);
    headers.push(HASH_COL);
  }
  return headers;
}
function rowToRecord_(headers, values) {
  var rec = {};
  headers.forEach(function (h, i) { rec[h] = values[i]; });
  return rec;
}
function writeRecordToRow_(sh, headers, rowNum, rec, hash) {
  headers.forEach(function (h, i) {
    var v;
    if (h === HASH_COL) v = hash;
    else if (h in rec) v = rec[h];
    else return;
    var cell = sh.getRange(rowNum, i + 1);
    if (TEXT_COLS.indexOf(h) >= 0) cell.setNumberFormat('@');
    cell.setValue(v);
  });
}
function findRowById_(sh, headers, id) {
  var idCol = headers.indexOf('id') + 1;
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, idCol, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (str_(ids[i][0]) === id) return i + 2;
  return 0;
}

// ---- Firestore -> Sheet (web app) -----------------------------------------------------------
function doPost(e) {
  return handleSheetSyncPost_(e);
}

function handleSheetSyncPost_(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var body = JSON.parse(e.postData.contents);
    if (body.secret !== PropertiesService.getScriptProperties().getProperty('SYNC_SECRET')) {
      return json_({ ok: false, error: 'unauthorized' });
    }
    if (body.action !== 'upsert' || !body.record || !body.record.id) {
      return json_({ ok: false, error: 'bad request' });
    }
    var sh = getSheet_();
    var headers = getHeaders_(sh);
    var rec = body.record;
    var rowNum = findRowById_(sh, headers, str_(rec.id));
    if (!rowNum) rowNum = sh.getLastRow() + 1; // new row appended at the bottom
    writeRecordToRow_(sh, headers, rowNum, rec, body.hash || hashRecord_(rec));
    return json_({ ok: true, row: rowNum });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---- Sheet -> Firestore (time trigger) ------------------------------------------------------
function syncChangedRows() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return; // previous run still going
  try {
    var props = PropertiesService.getScriptProperties();
    var url = props.getProperty('SHEETSYNC_URL');
    var secret = props.getProperty('SYNC_SECRET');
    if (!url || !secret) throw new Error('Set SHEETSYNC_URL and SYNC_SECRET in Script properties');

    var sh = getSheet_();
    var headers = getHeaders_(sh);
    var last = sh.getLastRow();
    if (last < 2) return;
    var data = sh.getRange(2, 1, last - 1, headers.length).getDisplayValues();
    var hashIdx = headers.indexOf(HASH_COL);
    var now = new Date();
    var batch = []; // { rowNum, rec }

    data.forEach(function (values, i) {
      var rec = rowToRecord_(headers, values);
      if (!str_(rec.id)) return;
      var hash = hashRecord_(rec);
      if (hash === str_(values[hashIdx])) return; // unchanged since last sync
      var upd = new Date(rec.updated_at);
      var everSynced = str_(values[hashIdx]) !== ''; // first sync keeps original timestamps
      if (everSynced && (isNaN(upd.getTime()) || now.getTime() - upd.getTime() > RECENT_MS)) {
        rec.updated_at = now.toISOString(); // the editing app did not bump it; do it here
        rec.updated_by = rec.updated_by || 'sheet';
      }
      batch.push({ rowNum: i + 2, rec: rec });
    });

    for (var s = 0; s < batch.length; s += 100) {
      var chunk = batch.slice(s, s + 100);
      var resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({ secret: secret, records: chunk.map(function (b) { return b.rec; }) }),
        muteHttpExceptions: true
      });
      var out = JSON.parse(resp.getContentText());
      if (resp.getResponseCode() !== 200 || !out.ok) throw new Error('sheetSync failed: ' + resp.getContentText());
      var byId = {};
      out.results.forEach(function (r) { byId[r.id] = r; });
      chunk.forEach(function (b) {
        var r = byId[str_(b.rec.id)];
        if (!r) return;
        if (r.conflict) writeRecordToRow_(sh, headers, b.rowNum, r.record, r.hash); // Firestore was newer
        else writeRecordToRow_(sh, headers, b.rowNum, { updated_at: b.rec.updated_at, updated_by: b.rec.updated_by }, r.hash);
      });
    }
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor to install the 1-minute trigger. */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncChangedRows') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncChangedRows').timeBased().everyMinutes(1).create();
}

/**
 * Run once BEFORE enabling the Firestore trigger: stamps sync_hash on every existing row so the first
 * scan does not treat the whole sheet as changed, and pushes all rows to Firestore.
 */
function initialSyncAllRows() {
  var sh = getSheet_();
  getHeaders_(sh);
  syncChangedRows(); // no hash yet => every row counts as changed and is pushed
}
