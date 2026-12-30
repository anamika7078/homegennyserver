# Mobile App Brief: HRMS P0, Security foundation

**This is the one document the app team needs for HRMS phase P0.** The server and the website are built, and every
endpoint below was tested with live API calls (`npm run test:hrms`). Written against the app at `origin/main` @ `90ca7c8`.

**The current app keeps working without any change.** P0 has no new screen the app must have. Sections 2–5 are
small changes that make the app correct with the new rules; section 6 is optional.

### Where to work

- Create a branch **`hrms`** from your `main` and do all HRMS work there, phase by phase.
- Test against **homegenny.com** after we tell you P0 is deployed. P0 has no feature switch; everything is on.
- Merge `hrms` into your `main` only when we confirm the phase is live and signed off.

### Why

The HRMS starts with security: identity and bank numbers must not be shown to people who do not need them, every
full view must be logged, and office roles can be made to use an authenticator app.

| # | Section | App | Status |
|---|---|---|---|
| 1 | What changed on the server | All | ✅ Read first |
| 2 | Masked Aadhaar, PAN and bank account numbers | All | ✅ Ready (no break today) |
| 3 | RM eKYC: "Use Aadhaar on file" | RM | ✅ Ready |
| 4 | Login and session responses to handle | All | ✅ Ready |
| 5 | New attendance errors for the RM | RM | ✅ Ready |
| 6 | "Recent sign-ins" (optional) | All | ✅ Ready |
| 7 | Screen checklist | All | — |

**Common rules (same as earlier briefs)**
- All app text is English. Labels and messages here are the exact text to show.
- Base URL `/api/v1`. A successful response is `{ success: true, data }`; samples below show `data`.
- An error is `{ "statusCode": 400, "message": { "message": "<readable text>", "error": "<CODE>" } }`.
  **Show `message.message` as it is.**
- Timestamps are UTC ISO; show them in IST.

---

## 1. What changed on the server

1. **Masking.** Every API response now masks Aadhaar, PAN and bank account numbers, unless the signed-in role is
   allowed to see them in full. Defaults: Aadhaar in full for ADMIN and HR; PAN and bank account in full for ADMIN, HR
   and FINANCE. **STAFF, CLIENT, RM and BM always get them masked.** Admin can change this on the website.
2. **Masked input is ignored.** If a request body sends a masked value back (`XXXX-XXXX-1234`, `••••1234`,
   `****1234`) in an Aadhaar, PAN or account field, the server drops that field and keeps the number on file.
3. **2FA by policy.** Admin can require an authenticator app (TOTP) for office roles at login. **STAFF, CLIENT and RM
   can never be put on this list**, because the app has no authenticator step. So app logins do not change.
4. **Short sessions by policy.** Admin can set a role to sign in for a fixed number of hours (ADMIN: 8 h, as before).
   No app role is on that list today.
5. **Fixes** that touch the RM: direct attendance marking now refuses a day the client disputed, and a day on an
   approved invoice (section 5).

## 2. Masked Aadhaar, PAN and bank account numbers

| Field (any of these key names) | Masked looks like |
|---|---|
| `aadhaar_number`, `aadhaarNumber`, `aadhaar_no`, `aadhaar` | `XXXX-XXXX-7777` |
| `pan`, `pan_number`, `panNumber`, `pan_no` | `XXXXXX234F` |
| `account_number`, `accountNumber`, `bank_account_number`, `account_no` | `XXXXXXXX7890` |

Rules for the app:

- **Show the masked value as it is.** Do not try to rebuild or "unmask" it.
- **Never put a masked value into an editable text field.** If a form edits one of these, start the field empty and
  show the masked value as a hint under it: `On file: XXXX-XXXX-7777. Leave blank to keep it.`
- Only send the field when the user typed a new full number. (If a masked value is sent anyway, the server ignores it.)
- The company's own PAN and bank details (the `supplier` block on invoices and muster rolls) are **not** masked.

Checked in the current app: the staff salary screen already shows `accountNumberMasked`, and the RM intake and eKYC
screens type the number fresh. **Nothing breaks today.**

## 3. RM eKYC: "Use Aadhaar on file"

The RM no longer sees the full Aadhaar of a staff member, so the eKYC screen (`rm_track1_aadhaar_screen.dart`) can
send the OTP for the number on file without the RM typing it.

**Send OTP**: `POST /verification/aadhaar/generate-otp`

```json
{ "staff_id": "b0116bc6-b2db-45e3-a6af-530b285a777e" }
```

- `aadhaar_number` is now optional. Send it only when the RM typed a new 12-digit number; a typed number wins.
- Response (unchanged): `{ "reference_id": "…", "message": "OTP sent successfully" }`
- If there is no 12-digit number on file and none was typed: 400,
  `No 12-digit Aadhaar number on file for this staff member. Type the number to verify it.`

**Verify OTP**: `POST /verification/aadhaar/verify-otp`

```json
{ "reference_id": "…", "otp": "123456", "staff_id": "b0116bc6-…" }
```

- `aadhaar_number` is now optional here too (only used for the last 4 digits; the server uses the number on file).
- Response unchanged: `aadhaar_number_last4`, `name`, `dob`, `gender`, `address`, `verified`.

**Screen change:** under the Aadhaar field add a second button **`Use Aadhaar on file`** that calls generate-otp with
`staff_id` only. Keep **`Send OTP`** (typed number) as it is.

## 4. Login and session responses to handle

App roles (STAFF, CLIENT, RM) are not affected. These two cases only happen if an office user (HR, Finance, BM…)
signs in to the app:

| Login response | What it means | Show |
|---|---|---|
| `{ "requires_totp_setup": true, "user_id": "…", "otpauth_url": "…" }` | The role must use an authenticator app and has not set it up | `This account needs an authenticator app. Please sign in on homegenny.com.` |
| `{ "requires_2fa": true, "user_id": "…" }` | The role must enter an authenticator code | the same message |

Today the app does not handle these and would treat them as a failed login. Show the message instead.

**Session end:** `POST /auth/refresh` can now answer **403** with `Session has expired (N-hour limit). Please log in again.`
On 401 **or** 403 from `/auth/refresh`, clear the tokens and go to the login screen.

## 5. New attendance errors for the RM

`PUT /rm/attendance` (mark or clear a day directly) now refuses two cases with **400**:

| `message.error` | When | `message.message` (example) |
|---|---|---|
| `DAY_DISPUTED` | The client disputed this day | `The client has disputed this day. Only the RM can settle it, from the disputed-days list (Attendance → Disputes). Marking the day directly cannot overwrite a dispute.` |
| `DAY_INVOICED` | The day is on an approved invoice | `2030-07-10 is on approved invoice INV-… (approved). Attendance on an approved invoice cannot be changed; the correction goes through Finance.` |

Show `message.message`. For `DAY_DISPUTED`, offer a button to the disputed-days screen if the app has one.

## 6. "Recent sign-ins" (optional)

`GET /security/my-login-history?limit=20` (any signed-in user; max 50)

```json
{
  "items": [
    { "id": "…", "at": "2026-12-30T06:21:04.112Z", "success": true, "fail_reason": null,
      "ip_address": "::1", "user_agent": "Dart/3.5 (dart:io)", "device_id": null },
    { "id": "…", "at": "2026-12-30T06:20:51.870Z", "success": false, "fail_reason": "INVALID_CREDENTIALS",
      "ip_address": "::1", "user_agent": "Dart/3.5 (dart:io)", "device_id": null }
  ]
}
```

A simple list under **Profile → Security → Recent sign-ins**: date and time (IST), `Signed in` or
`Failed: <fail_reason in words>`, and the device. Useful so a staff member can spot a login that was not theirs.

## 7. Screen checklist

| Screen | Change | Needed? |
|---|---|---|
| RM → eKYC (Track 1 Aadhaar) | "Use Aadhaar on file" button (§3) | Recommended |
| Any form editing Aadhaar/PAN/account | Never prefill a masked value; hint "On file: …" (§2) | Rule for all future screens |
| Login | Handle `requires_totp_setup` / `requires_2fa` with the message (§4) | Recommended |
| Token refresh | 401 **or** 403 → back to login (§4) | Recommended |
| RM → mark attendance | Show `DAY_DISPUTED` / `DAY_INVOICED` messages (§5) | Recommended |
| Profile → Security | Recent sign-ins (§6) | Optional |
