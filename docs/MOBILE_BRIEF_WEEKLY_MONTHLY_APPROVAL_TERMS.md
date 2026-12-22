# Mobile brief: Terms consent + weekly/monthly attendance approval

**Status: APIs final and on the server.** Base: `https://homegenny.com/api/v1`.
Every answer comes in the usual envelope `{ success, data }`. The shapes below are the `data` part.
Calls use the logged-in user's bearer token unless marked *public*.

There are three changes:
1. Terms & Privacy: "I agree and continue" (client app + staff app)
2. Weekly approval card (client app)
3. Monthly approval card (client app)

---

## 1. Terms & Privacy (client app + staff app)

**Clients and staff have different Terms.** The client app uses the client Terms (`CLIENT_TERMS`), the staff app uses the staff Terms (`STAFF_TERMS`). The Privacy Policy (`PRIVACY`) is the same for both.

### Screens
- **Settings / Profile → two separate rows:** "Terms & Conditions" and "Privacy Policy". Each opens the text from the API: client app `GET /legal/client-terms`, staff app `GET /legal/staff-terms`, both apps `GET /legal/privacy`. Show `body_html` in a web view, or render `body_md`.
- **"I agree and continue" screen.** It shows the title and version of both documents, a link to each, and one checkbox:
  "I have read and agree to the Terms & Conditions and Privacy Policy".
  The button stays disabled until the box is ticked.
  - It appears right after OTP sign-up, before the profile form (client and staff).
  - It also appears on any later login or app start where `consent_required` is not empty, for example after we publish a new version.
- **Client → New staff request, last step (just before Submit):** a required tick "I agree to the Terms & Conditions", with a link to the text.

### APIs
```
GET /legal                (public) → { documents: [ { type: "CLIENT_TERMS", version: 1, title, updated_at },
                                                  { type: "STAFF_TERMS", … }, { type: "PRIVACY", … } ] }
GET /legal/client-terms   (public)  client app
GET /legal/staff-terms    (public)  staff app
GET /legal/privacy        (public)  both apps
→ { "type": "CLIENT_TERMS", "version": 1, "title": "Terms & Conditions for Clients", "updated_at": "2026-12-22",
    "body_md": "…", "body_html": "<p>…</p><h2>1. What HomeGenny does</h2>…" }
```
**What is still to agree to** comes in three places:
- the answer to `POST /auth/otp/verify`
- `GET /me/onboarding`
- `GET /me/consents`

All three have this field:
```
client: "consent_required": [ { "type": "CLIENT_TERMS", "version": 1 }, { "type": "PRIVACY", "version": 1 } ]
staff:  "consent_required": [ { "type": "STAFF_TERMS",  "version": 1 }, { "type": "PRIVACY", "version": 1 } ]
```
An empty list means nothing is pending. When it's not empty, show the agree screen. Load the texts named in the list. On Agree, send the same list back:
```
POST /me/consents
{ "accept": [ { "type": "CLIENT_TERMS", "version": 1 }, { "type": "PRIVACY", "version": 1 } ] }
→ { "consent_required": [] }
```
A staff login sending `CLIENT_TERMS` (or a client sending `STAFF_TERMS`) gets `400`.
`400 OLD_VERSION { current_version }` means a newer version was published in the meantime. Reload the texts and show them again.

**The gate.** When our Admin turns it on (it's off until your new build is with users), any write by a user who hasn't agreed returns:
`403 { error: "CONSENT_REQUIRED", consent_required: [...] }`. Reads keep working. If you get this error anywhere, open the agree screen.

**Staff request.** Send the client Terms version the client ticked:
```
POST /client/staff-requests
{ …existing fields…, "terms_version": 1 }
```
When the gate is on and the field is missing or old: `400 { error: "TERMS_NOT_ACCEPTED", current_version: 1 }`. Show the tick again with the current text.
Get the current version from `GET /legal/client-terms` when the request screen opens.

---

## 2 + 3. Attendance approval cards (client app)

Staff mark attendance in the app as today. The client then approves:
- **each week (Monday to Sunday)**: approving confirms those days for billing;
- **each month**: approving sends that staff member's month to invoicing. **No invoice is made until the month is approved.**

Nothing is approved automatically. If the client doesn't approve, the RM approves for them from the office website after they confirm by phone or on paper.

### Card design
It looks like the staff snapshot card, but simpler:
```
┌───────────────────────────────────────────────┐
│ (A)  Anamika · Skilled Caretaker              │
│      Week · 14–20 Dec           6 present      │
│                                               │
│   M   T   W   T   F   S   S                    │
│   ●   ●   ●   ●   ●   ●   ○                    │
│  14  15  16  17  18  19  20                    │
│                                               │
│            [  Approve attendance  ]           │
└───────────────────────────────────────────────┘
```
- **Not on this card:** replacement lines, Daily care, Instruct, Location, Chat.
- Every day comes with both `day_of_month` (14) and the day name (`day_name` "Monday", `day_abbr` "Mon", `day_short` "M"). Show either one, or both, as you prefer.
- **Week:** always 7 dots, Monday to Sunday.
- **Month:** 28–31 dots, best shown in rows of 7 numbered 1, 2, 3 …
- Dot colour comes from `color`:
  - `GREEN`: present
  - `AMBER`: half day
  - `RED`: absent
  - `BLUE`: leave
  - `GREY`: not marked or week off
  - `PURPLE`: disputed, under RM review
- The button depends on `approval.status`:
  - `PENDING`: active **Approve** button.
  - `APPROVED`: a green "Approved ✓" with `approved_at`. When `approved_via` is `RM_ON_BEHALF`, write "Approved by your RM".
  - `NOT_DUE`: the week or month isn't over yet. Show the dots, a disabled button, and `blocked_reason`.
  - `BLOCKED`: a day is disputed. Disabled button with `blocked_reason` ("1 day under RM review…").
- `approval.changed_after_approval = true` means the attendance changed after an earlier approval, so it needs approving again. Show a small note.
- Optional: tapping a dot opens the existing dispute sheet `POST /client/attendance/:attendance_id/dispute`.

**Where to show it:**
- **Home:** a banner "Approve attendance (N)" when `GET /client/attendance/cards/pending` returns `total > 0`. Tapping it opens the screen below.
- **New screen "Attendance approval":** two tabs, **Week | Month**, with ‹ › arrows to move between periods (use `previous` / `next`). It opens on the last finished week or month.

### APIs
```
GET /client/attendance/cards?period=week                    (last finished Mon–Sun week)
GET /client/attendance/cards?period=week&from=2026-12-16    (any day of the wanted week)
GET /client/attendance/cards?period=month                   (last month)
GET /client/attendance/cards?period=month&month=2026-11
```
```json
{
  "period": { "type": "WEEK", "from": "2026-12-14", "to": "2026-12-20", "label": "Week · 14–20 Dec", "ended": true },
  "previous": "2026-12-07",
  "next": "2026-12-21",
  "pending_count": 2,
  "cards": [
    {
      "placement_id": "uuid",
      "staff": { "id": "uuid", "first_name": "Anamika", "series": "SC", "series_label": "Skilled Caretaker",
                 "photo_url": "/client/staff/uuid/photo" },
      "days": [
        { "date": "2026-12-14", "day_of_month": 14, "day_name": "Monday", "day_abbr": "Mon", "day_short": "M",
          "attendance": "PRESENT", "client_status": "PENDING", "color": "GREEN",
          "attendance_id": "uuid", "future": false }
      ],
      "summary": { "present": 6, "half_day": 0, "absent": 0, "leave": 0, "none": 1, "marked": 6, "total_days": 7 },
      "approval": { "status": "PENDING", "can_approve": true, "blocked_reason": null,
                    "changed_after_approval": false, "approved_at": null, "approved_via": null }
    }
  ]
}
```
- For a month, `previous` and `next` are `YYYY-MM`. Pass them back as `month`.
- `attendance` is one of: PRESENT | HALF_DAY | ABSENT | LEAVE | NONE. `attendance_id` is null when the day isn't marked.
- One card is listed for each staff member with at least one marked day in the period.

**Home banner:**
```
GET /client/attendance/cards/pending
→ { "total": 3, "periods": [ { "type": "WEEK", "from": "2026-12-14", "to": "2026-12-20", "label": "Week · 14–20 Dec",
                               "ended": true, "pending": 1, "blocked": 0 }, … ] }
```
This covers the last 4 weeks and the last 2 months.

**Approve:**
```
POST /client/attendance/cards/approve
{ "placement_id": "uuid", "period": "week",  "from": "2026-12-14" }
{ "placement_id": "uuid", "period": "month", "month": "2026-11" }
→ the updated card (same shape as one item of cards[])
```
| Code | When |
|---|---|
| 201 | Approved. Calling it again returns the same card, so it's safe to retry. |
| 409 `PERIOD_NOT_ENDED` | The week or month isn't over yet |
| 409 `DAY_DISPUTED` | A day is under RM review. `dates` lists which. |
| 403 | That staff member isn't placed with this client |

### Notifications
Each one is a row in the client's notifications list, with `template` and `payload { period, from, to, placement_ids }`:

| template | When | Opens |
|---|---|---|
| `ATTENDANCE_WEEK_READY` | Monday 9 am, after the week ends | Approval screen, Week tab, `from` |
| `ATTENDANCE_MONTH_READY` | the 1st, 9 am | Approval screen, Month tab |
| `ATTENDANCE_APPROVAL_REMINDER` | the next two mornings if still pending | same as above |
| `ATTENDANCE_APPROVED_BY_RM` | when the RM approved for the client | Approval screen |

The old daily 9 pm "confirm today's attendance" note is no longer sent. The per-day approve and dispute APIs still work, so nothing you've already built breaks.
