# Mobile App Brief: HRMS P1, My Profile and office staff in the app

**This is the one document the app team needs for HRMS phase P1.** The server and the website are built,
and every endpoint below was tested with live API calls (`npm run test:hrms`, P1 part: 111 checks).
Written against the app at `origin/main` @ `90ca7c8`. P0's brief (`MOBILE_BRIEF_HRMS_P0.md`) still applies.

**The current app keeps working without any change.** Two things are new for the app: a **My Profile** screen
(field staff and office staff), and a new login role **EMPLOYEE** for office staff, who use the same app.

### Where to work

- Keep working on your **`hrms`** branch (made for P0).
- Test against **homegenny.com** once we tell you P1 is deployed. No feature switch: everything is on.
- Merge into your `main` only when we confirm P1 is live and signed off.

| # | Section | App | Status |
|---|---|---|---|
| 1 | What changed on the server | All | ✅ Read first |
| 2 | The EMPLOYEE role (office staff) | Login + home | ✅ Ready |
| 3 | My Profile | Staff + Employee | ✅ Ready |
| 4 | My employment history | Staff + Employee | ✅ Ready |
| 5 | Changes in existing responses | All | ✅ Ready |
| 6 | Screen checklist | All | — |

**Common rules (same as earlier briefs)**
- All app text is English. Labels and messages here are the exact text to show.
- Base URL `/api/v1`. A successful response is `{ success: true, data }`; samples below show `data`.
- An error is `{ "statusCode": 400, "message": { "message": "<readable text>", "error": "<CODE>" } }`. Show `message.message`.
- Dates (`dateOfBirth`, `joiningDate`, `effectiveFrom`…) are `YYYY-MM-DD` at midnight UTC: show the date only.
- Aadhaar, PAN and bank numbers arrive **masked** for the app's roles (P0). Show them as they are.

---

## 1. What changed on the server

- Every person who works for HomeGenny has **one employee record**: field staff (created when HR onboards
  them from the pipeline) and office staff (created by HR directly).
- The record now holds the full HR master: personal details, emergency contacts, employment (department,
  designation, grade, location, reporting manager, probation, notice period, contract), statutory numbers,
  bank account with history, family and nominees.
- Office staff get a login of the new role **EMPLOYEE** and sign in to the **same app** by mobile OTP
  (fixed `123456` until the SMS provider, as for staff and clients).
- Employee IDs for new people look like `HG-OFF-0001` (office) and `HG-FLD-0001` (field). Older IDs stay as they were.

## 2. The EMPLOYEE role (office staff)

Login is the same OTP flow the app already uses:

1. `POST /auth/otp/send` `{ "phone": "9876543210" }` → `{ "sent": true, "is_registered": true, "role": "EMPLOYEE", "use_password_login": false, … }`
2. `POST /auth/otp/verify` `{ "phone": "9876543210", "otp": "123456" }` → the normal login response, with `user.role = "EMPLOYEE"`.

**What the app must do:** today the app knows `STAFF` and `CLIENT` homes. For `EMPLOYEE`, show a simple home
with one card, **My Profile** (section 3), and the text:

`Welcome to HomeGenny. Your HR services (leave, payslips, requests) will appear here.`

Do not send an EMPLOYEE to the staff or client home: those screens call staff/client endpoints that answer
403 for this role. (P3 builds the full "My HR" area; P4 adds leave.)

## 3. My Profile

`GET /me/profile` (any signed-in user who has an employee record; 404 if there is none)

Field staff without an employee record yet (HR has not onboarded them) get **404**: hide the card, or show
`Your employee record is being set up by HR.`

Sample (trimmed):

```json
{
  "id": "03dfc4af-…",
  "employeeId": "HG-OFF-0001",
  "fullName": "Neha Sharma",
  "mobile": "9876543210",
  "email": "neha@homegenny.com",
  "personalEmail": null,
  "dateOfBirth": "1991-05-12T00:00:00.000Z",
  "gender": "Female",
  "bloodGroup": "B+",
  "address": "7 Test Lane", "city": "Delhi", "state": "Delhi", "pincode": "110017",
  "permanentAddress": { "line": "7 Test Lane", "city": "Delhi", "state": "Delhi", "pincode": "110017", "same_as_current": true },
  "emergencyContacts": [{ "name": "Kin One", "relation": "Sister", "mobile": "9811122233" }],
  "joiningDate": "2026-12-01T00:00:00.000Z",
  "status": "Probation",
  "kind": "OFFICE",
  "job_title": "Accounts Executive",
  "employmentType": "Permanent",
  "workArrangement": "OFFICE",
  "category": { "name": "Office Staff", "kind": "OFFICE" },
  "branch": { "name": "HQ" },
  "legalEntity": { "name": "Veejay Shri Manpower Services LLP" },
  "departmentRef": { "name": "Accounts" },
  "designationRef": { "name": "Accounts Executive" },
  "grade": { "name": "G3", "level": 3 },
  "reportingManagerUser": { "fullName": "Priya HR", "phone": "9800000008", "role": "HR" },
  "probationMonths": 6, "probationEndDate": "2027-06-01T00:00:00.000Z", "confirmationDate": null,
  "noticePeriodDays": 30,
  "contractType": "PERMANENT", "contractStart": "2026-12-01T00:00:00.000Z", "contractEnd": null,
  "statutory": {
    "pan_number": "XXXXXX234F", "aadhaar_number": "XXXX-XXXX-2346", "aadhaar_on_file": true,
    "uan": "100200300400", "esic_number": null, "pt_applicable": true
  },
  "bank": { "account_holder_name": "Neha Sharma", "account_number": "XXXXXXXX5544", "ifsc": "ICIC0004321", "bank_name": "ICICI", "verified": true },
  "familyMembers": [
    { "name": "Ravi", "relation": "SPOUSE", "isDependent": true, "isNominee": true, "nomineeSharePct": "50", "insuranceEligible": true }
  ],
  "customFields": { "shirt_size": "M" },
  "pipeline": null,
  "is_working": true
}
```

For a field staff member `kind` is `"FIELD"`, `pipeline` is `{ "staff_code": "…", "series": "COOK" }`,
`job_title` is their service (Cook, Maid, Unskilled Caretaker…), and `reportingManagerUser` is their RM.

**Screen: Profile → My Profile** (read-only; changes are made by HR in P1, by the employee as a request in P3):

| Block | Show |
|---|---|
| Header | `fullName`, `job_title`, `employeeId`, status pill (`status`) |
| Personal | Mobile, email, date of birth, gender, blood group, current address, permanent address (`same_as_current` → `Same as current address`) |
| Emergency contacts | each `name (relation) mobile` |
| Job | Department (`departmentRef.name`), designation (`designationRef.name`), grade, location (`branch.name`), company (`legalEntity.name`), joined (`joiningDate`), employment type, probation (`probationMonths` months, ends `probationEndDate`), notice period |
| Reporting to | `reportingManagerUser.fullName` with a call button (`phone`) |
| IDs | PAN, Aadhaar, UAN, ESIC: exactly as sent (masked) |
| Bank | holder, account (masked), IFSC, bank; `verified=false` → `Not verified yet` |
| Family & nominees | name, relation, nominee share |

Status pill colours: Active / Confirmed green; Probation / Notice Period / On Leave amber; Suspended / Exited red; On Hold grey.

Empty values are `null`: show `—`.

## 4. My employment history

`GET /me/job-history` → list, newest first:

```json
[
  { "field": "designation", "oldValue": "Accounts Assistant", "newValue": "Accounts Executive", "effectiveFrom": "2026-12-15T00:00:00.000Z", "reason": "Promoted" },
  { "field": "salary", "oldValue": "30000", "newValue": "32000", "effectiveFrom": "2026-12-15T00:00:00.000Z", "reason": "Annual revision" },
  { "field": "joined", "oldValue": null, "newValue": "Accounts Assistant · Accounts", "effectiveFrom": "2026-12-01T00:00:00.000Z", "reason": "Created by HR" }
]
```

Labels for `field`: `joined` Joined, `department` Department, `designation` Designation, `grade` Grade,
`reporting_manager` Reporting manager, `location` Location, `entity` Company, `business_unit` Business unit,
`category` Category, `salary` Salary, `status` Status, `employment_type` Employment type, `work_arrangement` Work arrangement.

**Screen: My Profile → Employment history:** a timeline, one row per entry: date, label, `old → new`, reason.
Show a salary row as amounts (`₹30,000 → ₹32,000`).

## 5. Changes in existing responses

- Employee `status` can now be `Probation`, `Confirmed`, `Notice Period`, `On Leave`, `Suspended`, `On Hold` or
  `Exited` (besides the older `Active`, `Inactive`, `Resigned`). Do not assume only Active/Inactive.
- Nothing the app calls today was removed or renamed.

## 6. Screen checklist

| Screen | Change | Needed? |
|---|---|---|
| Login routing | `role = EMPLOYEE` → the simple employee home (section 2), not staff or client | **Yes** (or office staff cannot use the app) |
| Profile → My Profile | New read-only screen (section 3), for STAFF and EMPLOYEE | Yes |
| My Profile → Employment history | Timeline (section 4) | Yes |
| Status pills | The new status values (section 5) | Yes |
