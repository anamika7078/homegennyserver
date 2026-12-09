# Mobile App Brief — Care Task Proof (photo proof, medicine calendar, food chart, verification)

**This is the one document the mobile team needs for this work.** Everything below is built on the
backend and was tested with live API calls. The JSON samples are real responses from a test household,
trimmed where marked `…`.

| # | Section | App | Status |
|---|---|---|---|
| 0 | Rollout: what changes for the app in the field today | Staff | ✅ Read first |
| 1 | Push notifications: device token + what each push opens | All | ✅ Ready |
| 2 | Today's checklist: new task fields | Staff | ✅ Ready |
| 3 | Photo proof: camera, upload, rules | Staff | ✅ Ready |
| 4 | Mark done / skip / reminder seen / meal not eaten | Staff | ✅ Ready |
| 5 | Food chart and allergy acknowledgement | Staff | ✅ Ready |
| 6 | Check-in photo and night checks | Staff | ✅ Ready |
| 7 | My score | Staff | ✅ Ready |
| 8 | Medicine calendar in the care plan | Client | ✅ Ready |
| 9 | Food profile: new fields | Client | ✅ Ready |
| 10 | Proof gallery, daily summary, score, audit trail, weekly PDF | Client | ✅ Ready |
| 11 | Screen checklist | Both | — |
| 12 | Testing the whole system, end to end | All | ✅ Server ready |

**Common rules (same as earlier briefs)**
- All app text is English. Labels and messages here are the exact text to show.
- Base URL `/api/v1`. A successful response is `{ success: true, data }`; samples below show `data`.
- An error is `{ "statusCode": 400, "message": { "message": "<readable text>", "error": "Bad Request" } }`.
  **Show `message.message` as it is.** Every rule below has a readable message; the app does not need its own copy of the rules.
- Times: `time` / `scheduled_time` are IST `HH:MM`. Timestamps (`window_start`, `done_at`, …) are UTC ISO; show them in IST.

---

## 0. Rollout: what changes for the app in the field today

Two server switches (Admin → Care Settings) stay **off** until your new build is with the staff:

| Switch | Off (now) | On (after your release) |
|---|---|---|
| `proof_required` | A task marked done without its photos is accepted and flagged `PARTIAL_PROOF`. | Done without the required photos → 400 `Proof missing: medicine photo. Upload it with this task, then mark done.` |
| `allergy_required` | The food chart is shown; acknowledging is optional. | A meal cannot be marked done (and a cook cannot log a meal) until today's food chart is acknowledged. The client cannot save a food profile without allergies or "No known allergies". |

The current app keeps working: new task types (`MEAL`, `NIGHT_CHECK`, `PATIENT_CHECKIN`) appear in the
checklist; old builds show them with the generic icon and Done/Skip still work.

**Tell us your release date** so the switches go on the same day.

---

## 1. Push notifications

### 1.1 Register the device (all roles)

After login, and every time FCM gives a new token:

```
POST /me/device-token
{ "token": "<FCM registration token>", "platform": "ANDROID", "app_version": "2.0.0" }
→ { "id": "…", "platform": "ANDROID", "push_enabled": true }
```

On logout: `DELETE /me/device-token` with body `{ "token": "<same token>" }` → `{ "removed": 1 }`.

Errors: `token must be the FCM registration token.` (shorter than 20 characters) · `platform must be ANDROID, IOS or WEB.`

`push_enabled: false` means the server has no Firebase key yet. Register anyway; push starts when the key is added.
**We need the Firebase service-account JSON of the project your app uses** (the one in `google-services.json`).

### 1.2 What each push carries and opens

Every push has `notification { title, body }` and `data` with string values. Android channel: `homegenny_alerts` (high priority, default sound). Create it in the app.
The same message also appears in the in-app notification list.

| `data.template` | Who gets it | Other `data` keys | Open |
|---|---|---|---|
| `CARE_TASK_REMINDER` | Caretaker, at the medicine/reading time, then every 5 min until acknowledged | `placement_id, task_id, type, reminder` | The task; call `POST /staff/care/tasks/:id/ack` (stops the repeats) |
| `CARE_DOSE_MISSED` | RM + family, 30 min after a medicine time with no Done | `placement_id, task_id, type` | Client: today's checklist |
| `CARE_TASK_MISSED` | RM (+ family for readings and night checks) when a task's window closes | `placement_id, task_id, type` | Client: today's checklist |
| `CARE_MEAL_NOT_CONSUMED` | Family | `placement_id, task_id, reason` | Client: today's checklist |
| `CARE_PLAN_UPDATED` | Caretaker (any change); family when the RM changed it | `placement_id, plan_id, version, by_role` | Staff: the plan (read + acknowledge). Client: the plan |
| `FOOD_PROFILE_UPDATED` | Caretaker / cook (any change); family when the RM changed it | `food_profile_id, version, by_role` | Staff: the food chart (acknowledge again) |
| `CARE_DAILY_SUMMARY` | Family, 21:00 | `placement_id, date, total, done, missed, with_proof, flagged, score` | Client: the daily summary (§10.2) |

Samples: title `Medicine due: Metformin 500 mg · after food`, body `08:00 — tap to open the task and add proof.`
· title `Breakfast not eaten`, body `Reason: nausea — Felt sick after medicine (Asha Test Nurse).`
· title `Food chart updated — please read`.

---

## 2. Today's checklist: new task fields (Staff)

`GET /staff/care/today` — same endpoint as now; each placement and each task has new fields:

```json
{
  "date": "2026-12-09",
  "placements": [{
    "placement_id": "327fadf5-…",
    "client": { "id": "…", "name": "Proof Test House", "address": "…" },
    "plan": { "id": "…", "version": 1, "acknowledged": false, "changes": [ … ] },
    "food_chart": { "version": 1, "red": [ … ], "amber": [ … ], … },        // §5
    "allergy_ack_required": true,                                          // §5
    "summary": { "total": 16, "done": 3, "pending": 12, "missed": 0, "skipped": 1, … },
    "tasks": [ …task… ],
    "report": null
  }]
}
```

A task:

```json
{
  "id": "d2f8ebd3-52e0-4306-ad2a-419edb7c1282",
  "date": "2026-12-09",
  "type": "MEDICATION",
  "title": "Metformin 500 mg · after food",
  "time": "08:00",
  "status": "PENDING",
  "window_start": "2026-12-09T02:00:00.000Z",
  "window_end": "2026-12-09T03:00:00.000Z",
  "due_soon": false,
  "acknowledged_at": null,
  "reminder_count": 0,
  "flags": [],
  "review_status": "NONE",
  "consumption": null,
  "not_consumed_reason": null,
  "proof": {
    "type": "MEDICATION",
    "required": ["MEDICINE"],
    "video_instead": false,
    "uploaded": [],
    "missing": ["MEDICINE"]
  },
  "target": { "route": "ORAL", "food_relation": "AFTER" },
  "value": null, "out_of_range": false, "skip_reason": null, "notes": null, "photo_file_ids": [], "done_at": null
}
```

| Field | Meaning / what to show |
|---|---|
| `type` | `MEDICATION`, `VITAL`, `ACTIVITY`, `MEAL` (new), `NIGHT_CHECK` (new), `PATIENT_CHECKIN` (new) |
| `status` | `PENDING`, `DONE`, `SKIPPED`, `MISSED` (red) |
| `window_start` / `window_end` | When proof photos are accepted. Show "Photos from 07:30 to 08:30". |
| `due_soon` | Within 15 min of the time and not done → highlight the card ("Due in 15 min"). |
| `acknowledged_at` | The caretaker has seen the reminder. |
| `proof.required` | One entry per photo needed, by tag (see §3.2). Two `MOBILITY` = two photos. |
| `proof.video_instead` | One video can replace all the photos (walks, exercise). |
| `proof.uploaded` / `proof.missing` | Tags already uploaded for this task / still needed. **Enable "Mark Done" only when `missing` is empty** (or a video was uploaded where `video_instead` is true). |
| `flags` | `LATE`, `PARTIAL_PROOF`, `GPS_MISMATCH`, `OUTSIDE_WINDOW`, `MISSED`. Show as small badges. |
| `review_status` | `NONE`, `PENDING` (RM will check), `APPROVED`, `ESCALATED`, `EXCEPTION`. Optional badge "Under review". |
| `consumption` / `not_consumed_reason` | Meals only (§4.4). |

Default proof per task type (the RM can ask for more at one household; the app just follows `proof.required`):

| Type | Photos (tags) | Window |
|---|---|---|
| MEDICATION | MEDICINE (strip / tablet in hand) | 30 min before → 30 min after |
| MEAL | MEAL_BEFORE + MEAL_AFTER (plate before and after) | 45 → 45 |
| BATH (activity) | SETUP | 60 → 60 |
| Other ACTIVITY (walk, exercise, physio) | MOBILITY × 2, or one video | at the time → 30 min after (or the activity's duration) |
| VITAL | READING (the device screen) | 20 → 20 |
| PATIENT_CHECKIN | PATIENT | check-in → 30 min after |
| NIGHT_CHECK | NIGHT | 15 → 15 |

---

## 3. Photo proof (Staff)

### 3.1 Camera

- Open the in-app camera from the task card. Gallery pick is allowed, but the rules below still apply, so an old gallery photo is refused.
- **Read the photo time (EXIF `DateTimeOriginal`) before compressing**: compression strips EXIF. If there is no EXIF time, use the time the camera returned the photo.
- Compress to **JPEG ≤ 2 MB** (e.g. `flutter_image_compress`, quality ~70, long side 1600 px). PNG/HEIC are refused for proof.
- Video (only where `proof.video_instead` is true): **MP4 ≤ 20 MB**, keep it ≤ 30 s.
- **Upload straight after taking the photo.** The server refuses a photo whose time is more than **5 minutes** away from the upload time (anti-backdating). Do not queue proof photos for later. If the upload fails, ask for a new photo: show the server's message.
- Send the device location with every photo. No location is accepted, but the task is flagged `GPS_MISMATCH`.

### 3.2 Upload

`POST /care-files` — `multipart/form-data`:

| Field | Value |
|---|---|
| `file` | the JPEG / MP4 |
| `placement_id` | the placement |
| `kind` | `PHOTO` or `VIDEO` |
| `task_id` | the task this photo proves |
| `tag` | `MEDICINE`, `PATIENT`, `MEAL_BEFORE`, `MEAL_AFTER`, `READING`, `SETUP`, `MOBILITY`, `NIGHT`, `CHECKIN` (take it from `proof.missing`) |
| `captured_at` | ISO time the photo was taken (§3.1) |
| `lat`, `lng` | device location (optional, see above) |
| `device_meta` | optional JSON string, e.g. `{"model":"Pixel 7","os":"Android 14","app_version":"2.0.0"}` (max 16 KB) |

Response 201:

```json
{
  "id": "59404f40-e919-4238-af9f-d9264b7c901d",
  "kind": "PHOTO",
  "mime_type": "image/jpeg",
  "size": 632,
  "url": "/api/v1/care-files/59404f40-e919-4238-af9f-d9264b7c901d",
  "task_id": "c7f81814-d13b-4b4f-aabe-52ba233b4504",
  "tag": "PATIENT",
  "captured_at": "2026-12-08T21:12:54.308Z",
  "distance_m": 11,
  "home_known": true,
  "flags_added": [],
  "window": { "start": "2026-12-08T21:12:00.000Z", "end": "2026-12-08T21:42:00.000Z" }
}
```

`flags_added` can hold `GPS_MISMATCH` (more than 200 m from the house, or no location) and `OUTSIDE_WINDOW`
(taken after the window closed). The photo is still accepted; show "Saved — location does not match the house" so the caretaker knows the RM will check it.
Show the thumbnail on the task card (`url`, sent with the login token).

Refusals (show as is):

| When | Message |
|---|---|
| Photo time > 5 min from now | `Photo time does not match the server's. Check your phone's date and time, then take a new photo.` |
| Taken before the window opens | `This photo was taken before the task's time (it opens at 07:30). Take a new photo when it is time.` |
| Over 2 MB | `The photo is over 2 MB — compress it before uploading.` |
| Not a JPEG / MP4 | `Task proof must be a JPEG photo.` / `Task proof must be an MP4 video.` |
| Bad tag | `tag must be one of MEDICINE, PATIENT, …` |
| No `captured_at` | `captured_at is required: when the photo was taken (ISO time).` |
| Task already closed | `This task is already done.` / `This task is already skipped.` |
| Task of another placement | `task_id is not a task of this placement.` |

---

## 4. Task actions (Staff)

Every action below returns **the whole task** (same shape as §2, `proof` included): replace the card with the response.

### 4.1 Mark done

`POST /staff/care/tasks/:id/done`

```json
{}                                                        // most tasks
{ "value": { "systolic": 130, "diastolic": 85 } }        // blood pressure
{ "value": { "value": 110 } }                            // sugar, temperature, …
{ "consumption": "PARTIAL", "notes": "Ate half" }         // meal: FULL (default) or PARTIAL
```

The server checks the photos uploaded **for this task** against `proof.required`. Response: the task, `status: "DONE"`.

- Switch off: missing photos → accepted, `flags: ["PARTIAL_PROOF"]`.
- Switch on: missing photos → 400 `Proof missing: meal before photo, meal after photo. Upload it with this task, then mark done.`
- Done after the window → accepted with `LATE`.
- Meal when the food chart is not acknowledged today (switch on): 400 `Read today's food chart and acknowledge the allergies first.`
- Blood pressure without both numbers: `Blood pressure needs value.systolic and value.diastolic.`

### 4.2 Skip

`POST /staff/care/tasks/:id/skip { "reason": "Patient sleeping, will do in the evening" }` → the task, `status: "SKIPPED"`, `review_status: "PENDING"` (every skip goes to the RM).
No reason: `Say why it was skipped — the family sees this.`

### 4.3 Reminder seen

`POST /staff/care/tasks/:id/ack` (no body) → the task with `acknowledged_at` set. Call it when the caretaker opens a `CARE_TASK_REMINDER` push or taps "Seen". It stops the repeat reminders. It does not mark the task done.

### 4.4 Meal not eaten

`POST /staff/care/tasks/:id/not-consumed`

```json
{ "reason": "NAUSEA", "notes": "Felt sick after medicine" }
```

`reason`: `NAUSEA`, `REFUSED`, `FASTING`, `OTHER` (with `OTHER`, `notes` is required). No photo needed. The family is told.
Response: the task with `status: "DONE"`, `consumption: "NOT_CONSUMED"`, `not_consumed_reason: "NAUSEA"`.
Errors: `Say why it was not eaten: NAUSEA, REFUSED, FASTING, OTHER.` · `With reason OTHER, write what happened in notes.` · `Only a meal can be marked not eaten.`

Dropdown labels: Nausea · Refused · Fasting · Other.

---

## 5. Food chart and allergy acknowledgement (Staff and Cook)

`food_chart` is in `GET /staff/care/today` (caretaker) and `GET /staff/care/cook/today` (cook), per placement:

```json
{
  "version": 1,
  "red": [
    { "label": "Allergy", "item": "Peanuts" },
    { "label": "Intolerance", "item": "Lactose" },
    { "label": "With medicine", "item": "Grapefruit (with BP medicine)" }
  ],
  "amber": [
    { "label": "Restricted", "item": "Sugar" },
    { "label": "Restricted", "item": "Fried food" }
  ],
  "allergies_declared": true,
  "no_known_allergies": false,
  "texture": "SOFT",
  "diet_type": "VEG",
  "medical_diet_notes": "Diabetic diet, small portions"
}
```

When `allergy_ack_required` is true (first open of the day, and again after every food profile change):
1. Show a full-screen warning before the checklist: title **"Food safety for today"**, the `red` items in red ("Never give"), the `amber` items in amber ("Avoid / limit"), texture and diet notes.
2. Button **"I have read and understood"** →

```
POST /staff/care/allergy-ack
{ "placement_id": "327fadf5-…", "profile_version": 1 }
→ { "placement_id": "…", "profile_version": 1, "ack_date": "2026-12-09", "acknowledged": true, "food_chart": { … } }
```

If the family changed the profile meanwhile: **409** `The food chart changed (now version 2). Read it again and acknowledge that version.` Reload today, then show the warning again.
Keep the red items visible on every MEAL task card.

`MEAL` tasks come from the family's meal times (caretaker placements). The title includes the cook's dishes when there is a menu, e.g. `Lunch · Dal, Rice`.

---

## 6. Check-in photo and night checks (Staff)

**Check-in** (`POST /staff/attendance/check-in`, unchanged request) now also returns `patient_checkin_task_id`:

```json
{ "success": true, "status": "CHECKED_IN", "patient_checkin_task_id": "c7f81814-…", "at_home": true, "distance_m": 0, … }
```

Right after a successful check-in, open the camera for that task ("Photo of the patient"), upload with tag `PATIENT`, then mark it done. There is one such task per day: when the caretaker was already checked in (`already_checked_in: true`), `patient_checkin_task_id` is `null` and the task is in today's list instead.

**Night checks** (`type: "NIGHT_CHECK"`, at 22:00, 00:00, 02:00, 04:00, 06:00) appear on 24-hour duties and night shifts. One `NIGHT` photo each, within 15 min of the time. Set a local alarm for each slot of today's list.

---

## 7. My score (Staff)

`GET /staff/care/score?from=2026-12-03&to=2026-12-09` (default: last 7 days):

```json
{
  "from": "2026-12-03", "to": "2026-12-09",
  "placements": [{
    "placement_id": "327fadf5-…",
    "client_name": "Proof Test House",
    "average": 75,
    "days": [
      { "date": "2026-12-09", "frozen": false, "scheduled": 16, "closed": 4, "done_with_proof": 3,
        "missed": 0, "skipped": 1, "excepted": 0, "flagged": 1, "pending": 12, "score": 75 }
    ]
  }]
}
```

Score = done with photo proof ÷ (closed tasks − tasks the RM excused) × 100. Missed and skipped count as not done. Open tasks are not counted yet (`frozen: false` = today, still changing). `score` is `null` when nothing is closed yet: show "—".
Screen: big number (green 80 and above, amber 70–79, red below 70), a 7-day bar row, text "Tasks done with photo proof".

---

## 8. Medicine calendar in the care plan (Client)

`PUT /care/placements/:pid/plan` — each medicine gains:

| Field | Value |
|---|---|
| `frequency` | `DAILY` (default), `ALTERNATE` (every other day), `WEEKLY` |
| `start_date` | `YYYY-MM-DD`. **Required for `ALTERNATE`** (the first day it is given). Optional otherwise. |
| `end_date` | optional |
| `days_of_week` | `WEEKLY` only: `[1, 4]` = Monday and Thursday (1 = Monday … 7 = Sunday) |
| `prescription_file_id` | optional: a `PRESCRIPTION` upload (`POST /care-files`, `kind: PRESCRIPTION`) |

And the plan gains `night_checks`: `true` / `false` / `"AUTO"` (default: on for 24-hour duties and night shifts).

```json
{ "id": "af568d9e-…", "name": "Vitamin D3", "dose": "60000 IU", "route": "ORAL", "times": ["10:00"],
  "frequency": "WEEKLY", "days_of_week": [3], "food_relation": "ANY" }
```

Errors: `medications[0].days_of_week: pick the days, 1 = Monday … 7 = Sunday.` · `medications[0]: every-other-day medicine needs start_date (the first day it is given).`

`GET /care/placements/:pid/plan` → `plan.created_by_role`, `plan.created_by_name`, and each of `versions[]` has them too.
When `created_by_role` is `RM`, `BM` or `ADMIN`, show **"Edited by your HomeGenny RM"** on that version. The RM can now edit the plan and the food profile; the family is told by push (`CARE_PLAN_UPDATED` / `FOOD_PROFILE_UPDATED`, `by_role`).

Editor: frequency selector (Every day / Every other day / Some days of the week); for "Every other day" a start date; for weekly, Mon–Sun chips; "Attach prescription" (camera or file).

---

## 9. Food profile: new fields (Client)

`PUT /client/food-profile` — new optional fields (all are kept if an older app leaves them out):

| Field | Value |
|---|---|
| `intolerances` | list, e.g. `["Lactose"]` |
| `food_med_interactions` | list, e.g. `["Grapefruit (with BP medicine)"]` |
| `restricted` | list, e.g. `["Sugar", "Fried food"]` |
| `texture` | `REGULAR`, `SOFT`, `MASHED`, `PUREED`, `LIQUID` |
| `medical_diet_notes` | text |
| `no_known_allergies` | `true` when there are none. `allergies` and `no_known_allergies` together → `List the allergies or tick "No known allergies", not both.` |

Make allergies a **required step** in the profile wizard: chips for allergies, or a "No known allergies" tick. When the switch is on, saving without either → `Allergies are required: list them, or tick "No known allergies".`

---

## 10. Family screens (Client)

### 10.1 Proof gallery
`GET /care/placements/:pid/gallery?from=2026-12-09&to=2026-12-09` (the last 90 days are available):

```json
{
  "from": "2026-12-09", "to": "2026-12-09", "limited_from": null, "total": 1,
  "days": [{
    "date": "2026-12-09",
    "groups": [{
      "task": { "id": "c7f8…", "title": "Patient check-in photo", "type": "PATIENT_CHECKIN", "time": "02:42",
                "status": "DONE", "flags": [], "review_status": "NONE" },
      "files": [{ "id": "5940…", "kind": "PHOTO", "url": "/api/v1/care-files/5940…", "tag": "PATIENT",
                  "captured_at": "2026-12-08T21:12:54.308Z", "received_at": "2026-12-08T21:12:54.340Z",
                  "distance_m": 11, "gps": true, "gps_mismatch": false }]
    }]
  }]
}
```
Date picker → day → photos grouped by task, with "Taken 02:42" and a "Location mismatch" badge when `gps_mismatch`.

### 10.2 Daily summary
`GET /care/placements/:pid/summary?date=2026-12-09` (default today); also pushed at 21:00 (`CARE_DAILY_SUMMARY`):

```json
{
  "date": "2026-12-09", "total": 16, "done": 3, "missed": 0, "skipped": 1, "pending": 12,
  "with_proof": 1, "flagged": 1, "score": 75,
  "missed_tasks": [],
  "flagged_tasks": [{ "id": "507a…", "time": "04:00", "title": "Night check", "flags": ["PARTIAL_PROOF"] }]
}
```
Card: "Today: 3 of 16 done · 1 with photo proof · 0 missed", the score, then the missed and flagged lists.

### 10.3 Score
`GET /care/placements/:pid/score?from&to` → `{ staff: { id, name }, average, escalate_below: 80, days: [ same day objects as §7 ] }`.

### 10.4 Audit trail
`GET /care/placements/:pid/audit?from&to` (at most 31 days) — every step, newest first:

```json
{
  "items": [{
    "at": "2026-12-08T21:12:54.626Z",
    "event": "SKIPPED",
    "task": { "id": "674c…", "title": "Sponge bath", "time": "07:30", "date": "2026-12-09", "type": "ACTIVITY", "removed": false },
    "actor": { "role": "STAFF", "name": "Asha Test Nurse" },
    "payload": { "reason": "Patient sleeping, will do in the evening", "previous_status": "PENDING" }
  }]
}
```
`event`: `CREATED`, `REMINDED`, `ACKED`, `DONE`, `SKIPPED`, `MISSED`, `FLAGGED`, `REVIEWED`, `ESCALATED`, `REMOVED`. `actor.role` `SYSTEM` = HomeGenny (automatic).
List: "02:42 · Skipped · Sponge bath · Asha Test Nurse — Patient sleeping, will do in the evening".

### 10.5 Weekly audit PDF
`GET /care/placements/:pid/audit-report?week=2026-W50` (or any date in the week; default this week) → `application/pdf`, file name `care-audit-<monday>.pdf`.
Every task of the week with status, flags, a proof photo and the RM's decision. Button "Download weekly report"; open with the system viewer.

### 10.6 Missed-dose alert
On `CARE_DOSE_MISSED` show a red banner on the home card: "Medicine dose missed: Metformin 500 mg at 08:00". The task shows `status: "MISSED"` in the day view.

---

## 11. Screen checklist

**Staff app**
- [ ] Register / remove the FCM token (§1.1); `homegenny_alerts` channel; tap on a push opens the task
- [ ] Task card: proof checklist from `proof.required` / `missing`, window text, flags, "Due in 15 min", thumbnails
- [ ] In-app camera → compress → upload right away with tag, `captured_at`, location (§3)
- [ ] "Mark Done" enabled only when nothing is missing; server message shown on refusal
- [ ] "Seen" on reminders → `/ack`
- [ ] Meal: before/after photos, Full / Partial, "Not eaten" with reason dropdown
- [ ] Food safety full-screen warning + "I have read and understood" (§5), 409 handling
- [ ] After check-in: patient photo task (§6); night-check alarms
- [ ] My score screen (§7)

**Client app**
- [ ] Medicine frequency / days / start date / prescription in the plan editor (§8); "Edited by your HomeGenny RM"
- [ ] Food profile: new fields, allergies step required (§9)
- [ ] Proof gallery by date (§10.1)
- [ ] Daily summary card + 21:00 push (§10.2), score (§10.3)
- [ ] Audit trail (§10.4), weekly PDF download (§10.5)
- [ ] Missed-dose banner (§10.6)
- [ ] Register / remove the FCM token (§1.1)

## 12. Testing the whole system, end to end

The backend and the RM web screens are live on **https://homegenny.com** (API base `https://homegenny.com/api/v1`).
Test the new app builds against this server. Both switches (§0) are **off** there.

### 12.1 What you need

| Who | Where | Account |
|---|---|---|
| Client (family) | client app | a test client login: ask the backend team |
| Caretaker | staff app | a test caretaker **placed with that client** (active placement, check-in allowed): ask the backend team |
| RM | web, https://homegenny.com → **Daily Care** | the RM of that client: ask the backend team |
| Admin | web → **Care Settings** | only the backend team switches settings on this server |

Use a test household only. Do not use a real client: the family gets the pushes and the daily summary.

Before you start, as the client (or the RM on the web, Daily Care → the household → **Edit plan**):
- Care plan: one medicine about 30 minutes from now (§8), one vital reading, one meal.
- Food profile: one allergy, e.g. peanuts (§9).

**Push:** the server has no Firebase key yet, so `POST /me/device-token` returns `push_enabled: false` and no push reaches the phone.
Every message still appears in the in-app notification list, so test the screens from there. Send the backend team the
Firebase service-account JSON (§1.1); after that, repeat the push rows below (✉).

### 12.2 One full day, step by step

Do the steps in order. "Check" is what you should see. If a check fails, note the step number, the time, and the
`message.message` the server returned.

| # | Who / where | Do | Check |
|---|---|---|---|
| 1 | Staff app | Log in, register the device token (§1.1) | Response `{ push_enabled: false }` for now. No error. |
| 2 | Staff app | Check in at the client home (§6) | The response has `patient_checkin_task_id`. A **Photo of the patient** task is in today's list. |
| 3 | Staff app | Take the patient photo with the in-app camera, upload, Mark Done | Task `DONE`. No flags. The photo shows as a thumbnail on the card. |
| 4 | Staff app | Open today's checklist (§2) | Medicine, reading and meal are there, each with its window text and proof checklist. On a 24-hour duty or night shift, night checks too (22:00 to 06:00). |
| 5 | Staff app ✉ | Wait for the medicine time | Reminder in the notification list (✉ push), repeating every 5 min. Tap **Seen** → `/ack`. The repeats stop. |
| 6 | Staff app | Medicine: take the medicine photo, upload, Mark Done (§3, §4.1) | Task `DONE`, `proof.missing` empty, no flags. |
| 7 | Staff app | Meal: open it | Full-screen food-safety warning with the allergy. Tap **I have read and understood** (§5). |
| 8 | Staff app | Meal: before photo, after photo, **Partial**, Mark Done | Task `DONE`, consumption `PARTIAL`. |
| 9 | Staff app | Vital: enter the BP value and its photo, Mark Done | Task `DONE`, the value is saved on the task. |
| 10 | Staff app | Skip one task with a reason (§4.2) | Task `SKIPPED`, `review_status: PENDING`. |
| 11 | Staff app | Mark one task done **without** its photo | Accepted (the switch is off). The task has the `PARTIAL_PROOF` flag. |
| 12 | Staff app | Leave one medicine untouched for 30 minutes after its time | Task `MISSED`. The client and the RM get **Dose missed** (✉). |
| 13 | Client app | Proof gallery for today (§10.1) | Every photo from steps 3–9, grouped by task, with time and flags. |
| 14 | Client app | Missed-dose banner (§10.6) | Shows the dose from step 12. |
| 15 | RM web | **Daily Care** | The household shows a score for today and the last 7 days, and its alerts. |
| 16 | RM web | **Daily Care → Proof Review** | The skip (step 10) and the partial proof (step 11) are waiting. Approve one; mark the other **Exception** with a note. |
| 17 | RM web | Open the household | The score card changes after step 16 (an Exception leaves the score). The audit trail lists every step above. **Staff accountability** opens the caretaker's page. |
| 18 | Staff app | My score (§7) | Today's score and counts match the RM's view. |
| 19 | Client app | Score (§10.3), audit trail (§10.4) | Same numbers and steps as the RM sees. |
| 20 | Client app | Weekly audit PDF (§10.5) | A PDF downloads: one page per day, with photos. |
| 21 | Client app ✉ | At 21:00 IST | **Daily summary** in the notification list (✉ push); the summary card shows the same totals (§10.2). |

**Score check:** score = tasks done with proof ÷ (tasks closed − Exceptions) × 100. A late task, a skipped task, a missed task and
a done-without-photo task all count against it until the RM approves or marks an Exception.

### 12.3 Photo rules to test (step 6, on another task)

| Do | Expected |
|---|---|
| Upload a photo taken more than 5 minutes ago (old `captured_at`) | Refused: `Photo time does not match the server's. …` |
| Upload before the task's window opens | Refused |
| Upload after the window closes | Accepted, flag `OUTSIDE_WINDOW` |
| Upload with location more than 200 m from the home | Accepted, flag `GPS_MISMATCH` |
| Upload with location off | Accepted, flag `GPS_MISMATCH` |
| Upload a photo over 2 MB | Refused: `The photo is over 2 MB — compress it before uploading.` |
| Mark a `MISSED` task done | Accepted, flag `LATE` |
| Upload for a task that is already done | Refused: `This task is already done.` |
| Upload with a `task_id` from another household | Refused: `task_id is not a task of this placement.` |

Weak network: the 5-minute rule uses the phone's capture time. Upload right after taking the photo (§3.1). If uploads are
refused in homes with poor signal, tell the backend team: the limit is a setting.

### 12.4 With the switches on (only with the backend team)

The switches apply to **every caretaker and client on the server**, not only to the test household. They go on for a
short test window agreed with the backend team, and back off right after, until the release date.

| Switch | Do | Expected |
|---|---|---|
| `proof_required` | Mark a task done without its photo | 400 `Proof missing: … Upload it with this task, then mark done.` |
| `allergy_required` | Mark a meal done before acknowledging the food chart | 400 `Read today's food chart and acknowledge the allergies first.`; after **I have read and understood**, it goes through |
| `allergy_required` | Client saves the food profile with no allergies and without "No known allergies" | Refused, with the server message |

### 12.5 Next days

| When | Check |
|---|---|
| Next morning | Yesterday's score is fixed (it no longer changes) in the staff app, client app and RM web. |
| 3 days in a row under 80% (with `proof_required` on) | The RM gets one escalation for the caretaker. |

The backend team can run the score refresh, the day-end freeze or the 21:00 summary on demand for a test date, so you do not
have to wait. Ask them.

---

Questions: ask the backend team. Backend commits: care proof C0–C5 (`64a8277` … `a7054d1`) and later fixes on `main`.
