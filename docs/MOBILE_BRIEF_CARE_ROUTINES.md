# Mobile App Brief: Care Task List (Day/Night, routines, remarks, handover)

**This is the one document the app team needs for this work.** The server and the website are built,
and every endpoint below was tested with live API calls (`npm run test:care-routines`, 122 checks).
The JSON samples are real responses from a test home, trimmed where marked `…`.
Written against the app at `origin/main` @ `90ca7c8`.

### Why
After testing the app, management asked for the following:

1. Once a caregiver is assigned, the **family and admin** fill the daily task list, with **day and night separate**.
2. The caregiver sees the list after login, **at the client's house**.
3. Every task gets a **tick** and a **photo/video** where possible.
4. The family can choose **ready-made routines**.
5. **Remarks** on every task, written by the family and admin. **Caregivers only read them.**

Points 3 (tick, photo, video) and part of 1 (family writes the plan) were already in the app. This brief covers the rest.

| # | Section | App | Status |
|---|---|---|---|
| 0 | What changed on the server, and the rollout | All | ✅ Read first |
| 1 | One plan per home | Client + Staff | ✅ Ready |
| 2 | Day and Night in the plan editor | Client | ✅ Ready |
| 3 | "Add from a routine" | Client | ✅ Ready |
| 4 | Remarks on plan items | Client writes, Staff reads | ✅ Ready |
| 5 | Staff Today: Day/Night tabs, remarks, handover note | Staff | ✅ Ready |
| 6 | Handover notes | Staff writes, Client reads | ✅ Ready |
| 7 | Client day view: the whole home | Client | ✅ Ready |
| 8 | "Tasks only at the house" switch | Staff | ✅ Ready (switch off) |
| 9 | Push notifications | All | ✅ Ready |
| 10 | What the current app does until you ship | All | — |
| 11 | Screen checklist | Both | — |
| 12 | Testing | All | ✅ Server ready |

**Common rules (same as earlier briefs)**
- All app text is English. Labels and messages here are the exact text to show.
- Base URL `/api/v1`. A successful response is `{ success: true, data }`; samples below show `data`.
- An error is `{ "statusCode": 400, "message": { "message": "<readable text>", "error": "Bad Request" } }`.
  **Show `message.message` as it is.**
- Times (`time`, `times`, `scheduled_time`) are IST `HH:MM`. Timestamps are UTC ISO; show them in IST.

---

## 0. What changed on the server, and the rollout

| Change | What the app sees |
|---|---|
| **One plan per home.** A save reaches every caregiver of the home. A caregiver who joins later gets the home's plan. | Nothing to change. A day caregiver and a night caregiver see the same plan. |
| **Day and Night sections.** Every time of a medicine, check or activity is in Day (08:00–20:00 by default; Admin can change it) or Night. The family can move one time to the other section. | New fields `slots`, `sections`, `section_bounds` on the plan; `section` on every task. |
| **Each task goes to the caregiver on duty at its time**, worked out from the placement's shift start and hours. Medicines and readings go only to a Skilled Caretaker. A relief caregiver takes over the open tasks when they check in. | A caregiver's Today shows only their own tasks. The family sees the whole home (section 7). |
| **Routines.** Admin keeps ready-made task lists. The family picks one, it drops into the plan, the family changes it and saves. | New picker (section 3). |
| **Remarks** under every plan item, written by the family and the office. | Client writes them; staff reads them and taps "Read" (section 4). |
| **Handover notes** from one caregiver to the next. | Staff writes them; the next caregiver and the family read them (section 6). |

**Switches** (Admin → Care Settings):

| Switch | At deploy | When |
|---|---|---|
| `route_by_duty`: give each task to the caregiver on duty | **ON** | Server only; works with the current app. |
| `care_needs_checkin` (app switch): tasks only while checked in at the house | **OFF** | Switch it on only after your build is on every staff phone **and** the RM has fixed the home pins (section 8). |

**Tell us your release date** so the check-in switch goes on the same day.

---

## 1. One plan per home

`GET /care/placements/:pid/plan` is the same call as before. New fields:

```json
{
  "placement_id": "…",
  "plan": {
    "id": "…", "version": 8,
    "medications": [ { "id": "…", "name": "Metformin", "dose": "1000", "times": ["09:00", "21:00"],
                       "slots": [ { "time": "09:00", "section": "DAY", "set_by_hand": false },
                                  { "time": "21:00", "section": "NIGHT", "set_by_hand": false } ],
                       "remarks": [ … section 4 … ] } ],
    "vitals": [ … same: slots, remarks … ],
    "activities": [ { "id": "…", "type": "WALK", "title": "Evening walk", "times": ["17:30"],
                      "sections": { "17:30": "NIGHT" },
                      "slots": [ { "time": "17:30", "section": "NIGHT", "set_by_hand": true } ], "remarks": [] } ],
    "section_bounds": { "day_starts": "08:00", "night_starts": "20:00" },
    "applied_routines": [ { "id": "…", "version": 2, "name": "Bed-ridden patient", "applied_at": "…" } ],
    …
  },
  "home": {
    "caregivers": [
      { "placement_id": "…", "staff_name": "Asha", "series": "SKILLED_CARE", "duty": "08:00–20:00", "relief": false, "on_duty_today": true },
      { "placement_id": "…", "staff_name": "Neha", "series": "SKILLED_CARE", "duty": "20:00–08:00", "relief": false, "on_duty_today": true }
    ],
    "uncovered": [], "warnings": [], "section_bounds": { … }
  }
}
```

- `home` is present for the family (and office), not for staff.
- **Client plan screen:** when `home.caregivers` has more than one person, show a line above the plan:
  **"One plan for the whole home: Asha (08:00–20:00), Neha (20:00–08:00)"**. A relief caregiver gets " · relief" after the name.
- `home.warnings`: show each one as an amber note. Today there is one:
  *"Farah, Fiza: no duty start time is saved, so the tasks cannot be split by duty hours. Ask the RM to set the shift start time on the placement."*
- `applied_routines`: show **"Started from: Bed-ridden patient"** under the title when not empty.
- An Unskilled Caretaker's plan may now hold medicines when a Skilled Caretaker works in the same home. The UC never gets them as tasks.

---

## 2. Day and Night in the plan editor (Client)

Each time of a medicine, check or activity shows a chip: **☀ 09:00 Day** or **🌙 21:00 Night**.
- The section comes from the clock (`section_bounds`): Day from `day_starts` to `night_starts`, Night the rest.
- Tapping a chip moves that time to the other section. Show **✎** on a chip that was moved by hand.
  Tapping again puts it back by the clock.
- The editor sends only the hand-moved times, per item:

```json
PUT /care/placements/:pid/plan
{
  "activities": [
    { "id": "…", "type": "WALK", "title": "Evening walk", "times": ["17:30"], "sections": { "17:30": "NIGHT" } }
  ],
  …
}
```

- Send `"sections": {}` to clear an item's hand-moved times. If `sections` is **left out**, the server keeps what the item had,
  so the current build does not wipe them.
- Errors (show as they are):
  - `activities[0].sections: 11:00 is not one of its times (10:00).`
  - `activities[0].sections.10:00 must be DAY or NIGHT.`
- Plan "What changed" lists a move as e.g. **"Activity Evening walk at 17:30: 17:30 → Night"**.

The editor needs only `section_bounds` from the plan response to colour the chips. Do not hard-code 08:00/20:00, because Admin can change them.

---

## 3. "Add from a routine" (Client)

A button **"Add from a routine"** at the top of the plan editor.

**1. List:** `GET /care/routines` returns only the routines Admin has switched on.

```json
{ "count": 1, "items": [ {
  "id": "…", "name": "Bed-ridden patient", "suits": "A patient who stays in bed most of the day", "version": 2,
  "counts": { "checks": 2, "activities": 5 },
  "items": { "vitals": [ { "type": "TEMP", "times": ["09:00"] } … ],
             "activities": [ { "type": "POSITION_CHANGE", "title": "Turn in bed (change position)", "times": ["00:00","02:00", …] } … ],
             "dos": "Keep the bed sheet dry and without folds", "donts": "…", "night_checks": true } } ] }
```

Show each one as a card with a tick box: the name, the `suits` line, and "2 checks · 5 activities". Tapping a card can open its items (read only).
If the list is empty, show: **"No routines are switched on yet."**

**2. Draft:** after the family picks one or more routines and taps **"Add to the plan"**:

```json
POST /care/placements/:pid/plan/routine-draft
{ "routine_ids": ["…"], "base": { …the editor's current, unsaved plan, same shape as PUT plan… } }
→ {
  "saved": false,
  "draft": { "patient": {…}, "medications": [ …unchanged… ], "vitals": [ … ], "activities": [ … ],
             "diet_notes": …, "dos": "…", "donts": "…", "night_checks": true,
             "applied_routines": [ { "id": "…", "version": 2, "name": "Bed-ridden patient" } ] },
  "added": [ { "kind": "ACTIVITY", "text": "Turn in bed (change position) at 00:00, 02:00, …", "routine": "Bed-ridden patient" } ],
  "warnings": [ "Bed-ridden patient: its checks (TEMP, SPO2) were left out — readings are taken by a Skilled Caretaker, and this home has none." ],
  "note": "Nothing is saved yet. Change anything you need, then save the plan (PUT plan with this draft)."
}
```

- **Send `base`** (what is on screen), so the family's unsaved typing is kept. Without it the server starts from the saved plan.
- **Nothing is saved yet.** Replace the editor's lists with `draft` and show `added` as a list ("+ …") and `warnings` in amber.
- Merging rules (server side): a check type the plan already has gets the new times; an activity with the same type and title gets the new times; anything else is added. Applying the same routine twice adds nothing.
- Routines never contain medicines.
- **3. Save:** the normal `PUT plan` with the draft, including `"applied_routines": ["<routine id>", …]` (ids are enough).
  The plan then shows "Started from: …".
- Each home gets its own **copy**. If Admin changes the routine later, a home that already used it does not change.

---

## 4. Remarks on plan items

The family and the office write remarks under a medicine, a check or an activity. **The caregiver only reads them.**
Every plan item in `GET plan` and every task in `GET day` / `GET /staff/care/today` carries `remarks: [...]` (newest first):

```json
{ "id": "…", "item_type": "MEDICATION", "item_id": "…", "text": "Doctor says: stop if stomach upset.",
  "author_role": "RM", "author_name": "Pooja Mishra", "author_label": "Pooja Mishra (RM)",
  "created_at": "…", "updated_at": "…", "edited": false, "mine": false,
  "read_by": [ { "staff_name": "Neha", "at": "…" } ] }          ← family/office view
  "is_new": true                                                 ← caregiver view (instead of read_by)
```

Show `author_label` as it comes ("Family", "Pooja Mishra (RM)", "Ravi (Admin)").

**Client (and office):**

| Action | Call |
|---|---|
| Add | `POST /care/placements/:pid/plan/items/{MEDICATION\|VITAL\|ACTIVITY}/{itemId}/remarks` `{ "text": "Give with warm water." }` |
| Edit own | `PATCH /care/remarks/:id` `{ "text": "…" }` |
| Delete own | `DELETE /care/remarks/:id` |
| All remarks of the home | `GET /care/placements/:pid/remarks` |

- Under each remark show **"Read by Neha"** (`read_by`) or **"Not read yet"**.
- Show Edit/Delete only when `mine` is true. Ask before deleting: *"Delete this remark? The caregiver will no longer see it."*
- At most 500 characters. Errors: `Write the remark first.`, `A remark is at most 500 characters (this one is 501).`
- Adding a remark does **not** make a new plan version. The caregivers get one push (section 9).

**Staff (read only):**
- On the plan screen and on each task card show the remarks. Mark a new one (`is_new: true`) with a **"New"** badge.
- A **"Read"** button on each new remark: `POST /care/remarks/:id/read`, which returns the remark with `is_new: false`.
- `GET /staff/care/today` → each placement has `unread_remarks` (a number). Show it as a badge on the plan button.
- A caregiver who tries to write one gets 403: *"Caregivers read remarks; the family and the office write them."* Do not show the add box to staff at all.

---

## 5. Staff Today: Day/Night tabs, remarks, handover note

`GET /staff/care/today`: each placement now also has:

```json
{
  "placement_id": "…",
  "sections": { "DAY": { "total": 3, "done": 1, "pending": 2, "missed": 0 },
                "NIGHT": { "total": 0, "done": 0, "pending": 0, "missed": 0 } },
  "tasks": [ { "id": "…", "type": "MEDICATION", "time": "09:00", "section": "DAY", "remarks": [ … ], … } ],
  "unread_remarks": 2,
  "handover": { "id": "…", "from": { "name": "Asha" }, "section": "DAY", "text": "Ate little at lunch…", "created_at": "…" }
}
```

A real task from the day nurse's Today (test home, trimmed):

```json
{ "id": "7cffee0f-…", "date": "2026-12-29", "type": "MEDICATION", "item_id": "2443f8bf-…",
  "title": "Metformin 500 mg · after food", "time": "09:00", "section": "DAY", "status": "MISSED",
  "proof": { "type": "MEDICATION", "required": ["MEDICINE"], "video_instead": false, "uploaded": [], "missing": ["MEDICINE"] },
  "target": { "route": "ORAL", "food_relation": "AFTER", "prescription_file_id": "70622c55-…" },
  "remarks": [ { "id": "bc2b9469-…", "item_type": "MEDICATION", "item_id": "2443f8bf-…",
                 "text": "Doctor says: stop if stomach upset.", "author_role": "RM", "author_name": "Pooja Mishra",
                 "author_label": "Pooja Mishra (RM)", "created_at": "2026-12-29T07:08:18.841Z", "edited": false,
                 "mine": false, "is_new": true } ], … }
```
(`placements[0].sections` for that nurse: `{ "DAY": { "total": 4, "done": 0, "pending": 2, "missed": 2 }, "NIGHT": { "total": 1, … } }`, `unread_remarks: 1`.)

- **Two tabs: ☀ Day · 🌙 Night**, with counts from `sections` ("Day · 1/3 done"). Open the tab of the current time;
  hide a tab with `total: 0` when the other has tasks.
- **The list holds only this caregiver's tasks.** A day caregiver does not see the 21:00 dose; the night caregiver does.
  A 24-hour caregiver sees both tabs.
- A task can sit in a section by hand (e.g. a 19:30 medicine moved to Night); the task's `section` decides the tab, not the clock.
- `handover` (section 6): when not null, show it as a card **above the tabs**.

---

## 6. Handover notes

A caregiver going off duty leaves a short note for whoever comes next.

| Who | Call |
|---|---|
| Staff writes | `POST /staff/care/handovers` `{ "placement_id": "…", "text": "Ate little at lunch. BP 150/95 at 4 pm, told the family." }` (`section` is optional, default = now by the clock) |
| Staff reads (last 3 days) | `GET /care/placements/:pid/handovers` → `{ "unread": 1, "items": [ { "from": { "name": "Asha" }, "text": "…", "mine": false, "is_read": false, … } ] }` |
| Staff marks read | `POST /staff/care/handovers/:id/read` |
| Family reads (default last 7 days) | `GET /care/placements/:pid/handovers?from=&to=` → items with `read_by` |

- **Staff app:** prompt at check-out: **"Leave a note for the next caregiver?"** (text, max 1000 characters, optional).
  Also a "Handover note" button on Today.
- The next caregiver sees the newest unread note on Today (`handover`), taps **"Read"**, and it goes away.
- A home with one 24-hour caregiver can still use it (for the relief).
- Errors: `Write the note first.`, `A handover note is at most 1000 characters (this one is 1001).`
- **Client app:** list the notes on the day view (section 7) and in a "Handover notes" screen.

---

## 7. Client day view: the whole home

New: `GET /care/placements/:pid/home-day?date=YYYY-MM-DD` (family and office; staff get 400).

```json
{
  "date": "2026-12-29",
  "section_bounds": { "day_starts": "08:00", "night_starts": "20:00" },
  "caregivers": [ { "placement_id": "…", "staff_name": "Asha", "duty": "08:00–20:00", "relief": false, "on_duty_today": true }, … ],
  "warnings": [],
  "uncovered": [ { "time": "22:00", "section": "NIGHT", "type": "MEDICATION", "title": "Amlodipine 5 mg", "reason": "NO_CAREGIVER" } ],
  "sections": { "DAY": { "total": 4, "done": 0, "pending": 2, "missed": 2 }, "NIGHT": { … } },
  "per_caregiver": [ { "placement_id": "…", "staff_name": "Asha", "summary": {…}, "report": {…} } ],
  "tasks": [ { "id": "…", "time": "08:30", "section": "DAY", "title": "Check Blood pressure", "status": "MISSED",
               "placement_id": "…", "staff_name": "Asha", "remarks": [ … ], … } ],
  "handovers": [ { "from": { "name": "Asha" }, "section": "DAY", "text": "…", "created_at": "…" } ]
}
```

- Use this for the family's daily checklist screen instead of `GET day` (which shows one caregiver only).
  With one caregiver it returns the same tasks, plus `uncovered`.
- **Day / Night tabs** as on the staff side. When there is more than one caregiver, show the caregiver's name on each task.
- `uncovered` (today only): a red box **"Not covered today: nobody on duty will do these"**, one line each:
  `22:00 Amlodipine 5 mg · No caregiver on duty`. `reason` `NEEDS_SC` → *"Needs a Skilled Caretaker (the one on duty is Unskilled)"*.
- `handovers`: a "Handover notes" card under the tabs.

---

## 8. "Tasks only at the house" switch

Already on the server (`care_needs_checkin`, app switch, from `GET /app/version` `features`). **Off now.** When on:
- Ticking, skipping, readings and meal logs work only while the caregiver is **checked in at that house**.
  Otherwise the server answers 400: *"Check in at the house first: care tasks, readings and meals are recorded only while you are on duty."*
- **Staff app, when `features.care_needs_checkin` is true:** before check-in, show the list read-only with a banner
  **"Check in at the house to start ticking tasks"** and a "Check in" button; hide Done/Skip.
- The RM sees which homes are not ready (missing or wrong pin) on the website (Daily Care → "Home pins"). We switch it on only when that list is clean and your build is out.

---

## 9. Push notifications

| `template` | To | Title / body | Tap opens |
|---|---|---|---|
| `CARE_REMARK_ADDED` | caregivers of the home | "New note on Metformin" / "The family: Give with warm water." | Plan screen, scrolled to the item (`item_type`, `item_id`) |
| `CARE_REMARK_ADDED` | family (when the office wrote it) | "HomeGenny added a note on Metformin" | Plan screen |
| `CARE_HANDOVER` | the other caregivers of the home | "Handover note from Asha" / the text | Today |
| `CARE_PLAN_UPDATED` | every caregiver of the home (was: one) | as before | Plan screen |

Payload always has `placement_id`; remarks add `item_type`, `item_id`, `remark_id`; handovers add `handover_id`.

---

## 10. What the current app does until you ship

- The family can still write the plan. A save from the current build keeps hand-moved sections, routines and remarks, because it sends item `id`s and omits the new fields.
- Staff see only their own tasks already (server side), in one list. New fields (`section`, `remarks`, `handover`, `unread_remarks`) are ignored.
- Nobody can add a remark or a routine from the app until your build; the RM can from the website.

---

## 11. Screen checklist

**Client app**
- [ ] Plan screen: "One plan for the whole home" line, "Started from", warnings
- [ ] Plan editor: Day/Night chip per time, tap to move, ✎ for moved; send `sections`
- [ ] Plan editor: "Add from a routine" → list → draft with `base` → show added/warnings → save with `applied_routines`
- [ ] Remarks under each item: add, edit own, delete own, "Read by …" / "Not read yet"
- [ ] Day view from `home-day`: Day/Night tabs, caregiver name per task, "Not covered today" box, handover notes
- [ ] Push taps for `CARE_REMARK_ADDED`

**Staff app**
- [ ] Today: Day/Night tabs with counts; only own tasks
- [ ] Remarks on the task card and the plan screen, "New" badge, "Read" button, `unread_remarks` badge; no way to write one
- [ ] Handover card on Today + "Read"; "Leave a note" at check-out and from Today
- [ ] `care_needs_checkin` on: read-only list + "Check in at the house" banner
- [ ] Push taps for `CARE_REMARK_ADDED`, `CARE_HANDOVER`

---

## 12. Testing

Test server: homegenny.com (after our deploy). QA logins `96000xxxxx`, OTP `123456`, RM Pooja.
Ask us to set up a home with a **day and a night caregiver** (shift start times set) and to switch on a routine.

1. Family: open the plan and move one medicine time to Night. Save. The night caregiver gets the task; the day caregiver does not.
2. Family: "Add from a routine" → pick one → check the added list → change a time → save. The plan shows "Started from".
3. Family: add a remark under a medicine. Both caregivers get a push; it shows as "New" on the task. The night caregiver taps "Read"; the family sees "Read by …".
4. Caregiver: try to find a way to write a remark. There must be none.
5. Day caregiver: leave a handover note at check-out. The night caregiver sees it on Today and taps "Read". The family sees it on the day view.
6. Family: day view shows Day/Night tabs with names; in a home with only a day caregiver, a 22:00 medicine shows under "Not covered today".
7. Old build on one phone, new build on another: both keep working on the same home.
