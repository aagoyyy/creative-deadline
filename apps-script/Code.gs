/**
 * Creative <-> Strategic two-way sync, entirely in Apps Script (no Cloud Functions, works on Firebase Spark).
 *
 * Sheet "Contents"  <->  Firestore collection "tasks" (Firestore REST API + service account).
 * Runs every minute (installTrigger). Each run:
 *   1. finds sheet rows whose content hash differs from the `sync_hash` column (local edits)
 *   2. pulls Firestore tasks changed since the last run
 *   3. resolves conflicts (newest updated_at wins), writes both directions, stamps the hash on both sides
 *
 * Script properties (Project settings > Script properties):
 *   SERVICE_ACCOUNT_JSON  full JSON key of a Firebase service account (role: Cloud Datastore User)
 *   FIREBASE_PROJECT_ID   e.g. creative-dashboard-83d3e
 *
 * Keep this Apps Script project private: anyone who can edit it can read the key.
 */

var SHEET_NAME = 'Contents';
var HASH_COL = 'sync_hash';
var SYNCED_PROJECT = 'Organic';
var RECENT_MS = 5 * 60 * 1000;
var TEXT_COLS = ['post_date', 'dd_approval', 'updated_at'];

// sheet column -> Firestore field
var FIELD_MAP = {
  account: 'account', post_date: 'postDate', dd_approval: 'deadline', title: 'title',
  format: 'type', pillar: 'pillar', gdocs_url: 'link', asset_url: 'resultLink',
  ig_url: 'igUrl', tiktok_url: 'tiktokUrl', youtube_url: 'youtubeUrl'
};
var SHEET_TO_TASK_STATUS = {
  'Drafting': 'NOT STARTED', 'Progress on creative': 'START',
  'Final approval': 'APPROVAL 2', 'Done': 'DONE'
};
var TASK_TO_SHEET_STATUS = {
  'NOT STARTED': 'Drafting', 'START': 'Progress on creative', 'APPROVAL 1': 'Progress on creative',
  'APPROVAL 2': 'Final approval', 'DONE': 'Done'
};
var PROGRESS = { 'NOT STARTED': 0, 'START': 20, 'APPROVAL 1': 40, 'APPROVAL 2': 60, 'DONE': 100 };

function str_(v) { return v === null || v === undefined ? '' : String(v).trim(); }

// ---- hashing (SHA-1 over synced fields; never timestamps) -----------------------------------
function hashRecord_(rec) {
  var keys = Object.keys(FIELD_MAP).concat(['status']).sort();
  var payload = keys.map(function (k) { return k + '=' + str_(rec[k]); }).join('\n');
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, payload, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

// ---- mapping --------------------------------------------------------------------------------
function taskToRecord_(id, t) {
  var rec = { id: id };
  Object.keys(FIELD_MAP).forEach(function (col) { rec[col] = str_(t[FIELD_MAP[col]]); });
  var raw = str_(t.contentStatus);
  rec.status = raw && SHEET_TO_TASK_STATUS[raw] === t.status ? raw : (TASK_TO_SHEET_STATUS[t.status] || 'Drafting');
  rec.updated_at = str_(t.updatedAt);
  rec.updated_by = str_(t.updatedByName || t.pic);
  return rec;
}
function recordToFields_(rec) {
  var out = {};
  Object.keys(FIELD_MAP).forEach(function (col) { out[FIELD_MAP[col]] = str_(rec[col]); });
  var status = SHEET_TO_TASK_STATUS[str_(rec.status)] || 'NOT STARTED';
  out.contentStatus = str_(rec.status);
  out.status = status;
  out.progress = PROGRESS[status];
  return out;
}

// ---- Firestore REST -------------------------------------------------------------------------
function props_() { return PropertiesService.getScriptProperties(); }
function base_() {
  return 'https://firestore.googleapis.com/v1/projects/' + props_().getProperty('FIREBASE_PROJECT_ID') +
    '/databases/(default)/documents';
}
function b64url_(input) {
  var enc = typeof input === 'string' ? Utilities.base64EncodeWebSafe(input, Utilities.Charset.UTF_8)
                                      : Utilities.base64EncodeWebSafe(input);
  return enc.replace(/=+$/, '');
}
function token_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('fs_token');
  if (hit) return hit;
  var sa = JSON.parse(props_().getProperty('SERVICE_ACCOUNT_JSON'));
  var now = Math.floor(Date.now() / 1000);
  var head = b64url_(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  var claim = b64url_(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  }));
  var sig = b64url_(Utilities.computeRsaSha256Signature(head + '.' + claim, sa.private_key));
  var resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', muteHttpExceptions: true,
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }
  });
  var out = JSON.parse(resp.getContentText());
  if (!out.access_token) throw new Error('Token request failed: ' + resp.getContentText());
  cache.put('fs_token', out.access_token, 3000);
  return out.access_token;
}
function fs_(method, url, body) {
  var resp = UrlFetchApp.fetch(url, {
    method: method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token_() },
    payload: body ? JSON.stringify(body) : null
  });
  var code = resp.getResponseCode();
  if (code === 404) return null;
  if (code >= 300) throw new Error('Firestore ' + method + ' ' + code + ': ' + resp.getContentText());
  return JSON.parse(resp.getContentText());
}
function toFs_(v) {
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'number') return { integerValue: String(v) };
  return { stringValue: str_(v) };
}
function fromFs_(doc) {
  var out = {};
  Object.keys(doc.fields || {}).forEach(function (k) {
    var f = doc.fields[k];
    if ('stringValue' in f) out[k] = f.stringValue;
    else if ('integerValue' in f) out[k] = Number(f.integerValue);
    else if ('timestampValue' in f) out[k] = f.timestampValue;
  });
  return out;
}
function docId_(doc) { return doc.name.substring(doc.name.lastIndexOf('/') + 1); }

function getTask_(id) {
  var doc = fs_('get', base_() + '/tasks/' + encodeURIComponent(id));
  return doc ? fromFs_(doc) : null;
}
// PATCH creates the doc if missing and only touches the listed fields.
function patchTask_(id, fields) {
  var keys = Object.keys(fields);
  var q = keys.map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); }).join('&');
  var body = { fields: {} };
  keys.forEach(function (k) { body.fields[k] = toFs_(fields[k]); });
  fs_('patch', base_() + '/tasks/' + encodeURIComponent(id) + '?' + q, body);
}
function queryChangedSince_(iso) {
  var out = fs_('post', base_() + ':runQuery', { structuredQuery: {
    from: [{ collectionId: 'tasks' }],
    where: { fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN',
                            value: { timestampValue: iso } } },
    orderBy: [{ field: { fieldPath: 'updatedAt' }, direction: 'ASCENDING' }],
    limit: 300
  } });
  return (out || []).filter(function (r) { return r.document; }).map(function (r) {
    return { id: docId_(r.document), data: fromFs_(r.document) };
  });
}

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
function writeRow_(sh, headers, rowNum, rec, hash) {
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
function ms_(iso) { var t = new Date(iso || 0).getTime(); return isNaN(t) ? 0 : t; }

// ---- main -----------------------------------------------------------------------------------
function syncAll() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    var sh = getSheet_();
    var headers = getHeaders_(sh);
    var hashIdx = headers.indexOf(HASH_COL);
    var idIdx = headers.indexOf('id');
    var last = sh.getLastRow();
    var data = last >= 2 ? sh.getRange(2, 1, last - 1, headers.length).getDisplayValues() : [];
    var now = new Date();

    // 1. index rows, find locally edited (dirty) rows
    var rowOf = {};      // id -> rowNum
    var dirty = {};      // id -> record to push
    data.forEach(function (values, i) {
      var rec = {};
      headers.forEach(function (h, c) { rec[h] = values[c]; });
      var id = str_(values[idIdx]);
      if (!id) return;
      rowOf[id] = i + 2;
      var prev = str_(values[hashIdx]);
      if (hashRecord_(rec) === prev) return;
      if (prev && (!ms_(rec.updated_at) || now.getTime() - ms_(rec.updated_at) > RECENT_MS)) {
        rec.updated_at = now.toISOString(); // the editing app did not bump it
        rec.updated_by = rec.updated_by || 'sheet';
      }
      dirty[id] = rec;
    });

    // 2. pull Firestore changes since the last run
    var cursor = props_().getProperty('PULL_CURSOR') || '1970-01-01T00:00:00Z';
    var newCursor = cursor;
    queryChangedSince_(cursor).forEach(function (item) {
      var t = item.data;
      if (ms_(t.updatedAt) > ms_(newCursor)) newCursor = t.updatedAt;
      if (t.project !== SYNCED_PROJECT) return;
      var rec = taskToRecord_(item.id, t);
      var hash = hashRecord_(rec);
      if (t.syncHash === hash && rowOf[item.id]) return;      // echo of our own write
      if (dirty[item.id] && ms_(dirty[item.id].updated_at) >= ms_(t.updatedAt)) return; // sheet newer: push wins
      delete dirty[item.id];
      var rowNum = rowOf[item.id];
      if (!rowNum) { rowNum = sh.getLastRow() + 1; rowOf[item.id] = rowNum; }
      writeRow_(sh, headers, rowNum, rec, hash);
      if (t.syncHash !== hash) patchTask_(item.id, { syncHash: hash }); // does not change updatedAt
    });
    props_().setProperty('PULL_CURSOR', newCursor);

    // 3. push remaining dirty rows
    Object.keys(dirty).forEach(function (id) {
      var rec = dirty[id];
      var hash = hashRecord_(rec);
      var cur = getTask_(id);
      var fields = recordToFields_(rec);
      fields.syncHash = hash;
      fields.updatedAt = new Date(ms_(rec.updated_at) || Date.now());
      fields.updatedByName = str_(rec.updated_by);
      if (!cur) {
        fields.project = SYNCED_PROJECT;
        fields.code = 'SHEET · ' + id.substring(0, 6);
        fields.priority = 'MEDIUM';
        fields.workflowState = 'DRAFT'; // unassigned draft until a PIC is set in the creative app
        fields.pic = ''; fields.picUid = ''; fields.notes = '';
        fields.start = fields.deadline || fields.postDate;
        fields.startDate = fields.start;
        fields.createdAt = new Date();
        fields.source = 'sheet';
      } else if (ms_(cur.updatedAt) > ms_(rec.updated_at) && cur.syncHash !== hash) {
        // Firestore got newer between pull and push: take its version
        var back = taskToRecord_(id, cur);
        writeRow_(sh, headers, rowOf[id], back, hashRecord_(back));
        return;
      }
      patchTask_(id, fields);
      writeRow_(sh, headers, rowOf[id], { updated_at: rec.updated_at, updated_by: rec.updated_by }, hash);
      // keep PULL_CURSOR from re-reading our own write
      if (ms_(fields.updatedAt.toISOString()) > ms_(props_().getProperty('PULL_CURSOR'))) {
        props_().setProperty('PULL_CURSOR', fields.updatedAt.toISOString());
      }
    });
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor: installs the 1-minute trigger (and removes older copies). */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncAll') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncAll').timeBased().everyMinutes(1).create();
}

/** Run once first: connection check. Logs the number of Firestore tasks changed since the epoch. */
function testConnection() {
  Logger.log('Auth OK, tasks readable: ' + queryChangedSince_('1970-01-01T00:00:00Z').length + ' (max 300 shown)');
}
