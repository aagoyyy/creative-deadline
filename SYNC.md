# Sync: Creative dashboard (Firestore) <-> Strategic dashboard (Google Sheet `Contents`)

Two-way sync of the content list, written entirely in Apps Script (`apps-script/Code.gs`).
No Cloud Functions, so it works on the free Firebase **Spark** plan. Only tasks with
`project === "Organic"` are mirrored.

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

Status mapping (edit `SHEET_TO_TASK_STATUS` / `TASK_TO_SHEET_STATUS` in `Code.gs` if wrong):

| Sheet | Creative |
|---|---|
| Drafting | NOT STARTED |
| Progress on creative | START |
| (no equivalent) | APPROVAL 1 -> shown as "Progress on creative" |
| Final approval | APPROVAL 2 |
| Done | DONE |

Rows created in the sheet appear in Firestore as unassigned drafts (`workflowState: "DRAFT"`, no PIC).
Tasks created in the creative app appear as new rows at the bottom of `Contents`.
Deletes are not propagated. Conflict rule: newest `updated_at` wins. Loop guard: hash of synced
fields in `syncHash` (Firestore) and `sync_hash` (new sheet column, created automatically).

## Setup

1. Firebase Console > Project settings > Service accounts > Generate new private key (downloads a JSON file).
   Never commit this file.
2. Open the spreadsheet > Extensions > Apps Script. Paste `apps-script/Code.gs`.
   Keep this Apps Script project private (anyone who can edit it can read the key).
3. Project settings > Script properties, add:
   - `SERVICE_ACCOUNT_JSON`: the whole JSON from step 1
   - `FIREBASE_PROJECT_ID`: `creative-dashboard-83d3e`
4. Run `testConnection` once and approve the permissions. The log should show a task count.
5. Run `syncAll` once manually (first run imports everything), then run `installTrigger`.

Latency is up to about 1 minute in both directions. Firestore rules need no change (the service account
bypasses them). Cost on Spark: Firestore usage stays far below the free daily quota, because each run
makes one small query plus one request per changed row.
