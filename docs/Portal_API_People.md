# Gozy Business — Portal API · People (build plan 1.5)

Server (TEST): `https://business-api-test.gozy.ai`
Every call: header `Authorization: Bearer <Supabase login token of the Admin>`.
Only an **active Admin** linked to the login (`users.login_id`) gets in — and only sees **their own company**.
Portal address must be in the server setting `PORTAL_ORIGINS` (default `http://localhost:5173`).

| Page action | Call | Send | Get back |
|---|---|---|---|
| Who am I | `GET /api/portal/me` | — | `{ gozyId, name, company: { accountId, name } }` |
| Office list (base office choice) | `GET /api/portal/offices` | — | `[{ code, label, address_text }]` |
| People list | `GET /api/portal/people` | — | `[{ gozy_id, given_name, family_name, full_name, gender, role, status, work_email, whatsapp, job_title, employee_no, base_office_code, base_office, vehicle_type, dedicated_car, hours_from, hours_to, days, places_scope, personal_trips, book_for_others, many_cars, routines, guest_tokens, guest_from, guest_to, activated_at }]` |
| Add one person | `POST /api/portal/people` | `{ givenName, familyName, gender, workEmail, whatsapp, role, baseOffice, jobTitle, employeeNo, access: { vehicleType, dedicatedCar, hoursFrom, hoursTo, days, placesScope, personalTrips, bookForOthers, manyCars, routines }, guest: { tokens, from, to } }` | `201 { gozyId }` or `400 { errors: [...] }` |
| Edit person / access | `PATCH /api/portal/people/:gozyId` | any of the fields above | `{ ok: true }` or `400/404 { errors }` |
| Block / unblock / remove | `PATCH /api/portal/people/:gozyId` | `{ status: "blocked" }` · `{ status: "active" }` · `{ status: "archived" }` | `{ ok: true }` |
| Excel template | `GET /api/portal/people/template.xlsx` | — | the file (sheet "Help" lists the office codes) |
| Upload Excel | `POST /api/portal/people/upload` | multipart, field `file` | `{ added, failed, rows: [{ row, name, email, result, gozyId \| errors }] }` |
| Company QR | `GET /api/portal/company/qr.png` | — | PNG (WhatsApp "Hi Gozy, activate · DC950") |
| Activation email text | `GET /api/portal/company/activation-email` | — | `{ subject, text, whatsappLink }` |

Values: `gender` male / female · `role` user / executive / admin / guest · `vehicleType` team_only / executive_only / executive_first / any ·
`placesScope` any / company_places · `days` 1 (Mon) … 7 (Sun) · `hoursFrom/hoursTo` "07:00" (both, or both empty = 24/7) ·
`baseOffice` office code (DC950-O01) or name.
New people start as **invited**; they become **active** when they activate on WhatsApp (company QR → work email → code).
Unblocking someone who never activated puts them back to **invited**.
