# Sync: Creative dashboard (Firestore) <-> Strategic dashboard (Google Sheet `Contents`)

Two-way sync of the content list. Only tasks with `project === "Organic"` are mirrored.

| Sheet column | Firestore `tasks` field |
|---|---|
| id | document id |
| account | account |
| post_date | postDate |
| dd_approval | deadline |
| title | title |
| format | type |
| pillar | pillar |
| gdocs_url | link |
| asset_url | resultLink |
| ig_url / tiktok_url / youtube_url | igUrl / tiktokUrl / youtubeUrl |
| status | status (mapped) + contentStatus (original text) |
| updated_at / updated_by | updatedAt / updatedByName |

Status mapping (edit `SHEET_TO_TASK_STATUS` / `TASK_TO_SHEET_STATUS` in `functions/sync.js` if wrong):

| Sheet | Creative |
|---|---|
| Drafting | NOT STARTED |
| Progress on creative | START |
| (no equivalent) | APPROVAL 1 -> shown as "Progress on creative" |
| Final approval | APPROVAL 2 |
| Done | DONE |

Rows created in the sheet appear in Firestore as unassigned drafts (`workflowState: "DRAFT"`, no PIC).
Tasks created in the creative app appear as new rows at the bottom of `Contents`.
Deletes are not propagated. Conflict rule: newest `updated_at` wins. Loop guard: `syncHash` / `sync_hash`.

## Setup

1. Apps Script (spreadsheet > Extensions > Apps Script): paste `apps-script/Code.gs`.
   Merge with your strategic app's `doPost` if it has one (see header comment).
2. Pick a long random string as the shared key. In Script properties set `SYNC_SECRET` to it.
3. Deploy the Apps Script as a Web app (Execute as: me, Access: Anyone). Copy the `/exec` URL.
4. Firebase:
   ```bash
   firebase functions:secrets:set SYNC_SECRET
   firebase functions:secrets:set APPS_SCRIPT_URL
   firebase deploy --only functions:default:onTaskWritten,functions:default:sheetSync
   ```
5. Copy the deployed `sheetSync` URL into Script property `SHEETSYNC_URL`.
6. In Apps Script run `initialSyncAllRows` once (pushes existing rows to Firestore), then `installTrigger`.

Notes: Firestore rules need no change (Cloud Functions use the Admin SDK). Sync latency: sheet -> app up to
about 1 minute; app -> sheet a few seconds.
