# WorkLog

Adhoc Tracker is a module inside Talview WorkLog. The frontend is a static HTML app backed by its dedicated Supabase project (`edlpujkyxjcubvjdcmle`), originally named TADE.

## Deploy on Vercel

The live app is at **https://talview-worklog.vercel.app/**. The former `https://tade-one.vercel.app/` address redirects there. The Vercel project currently retains the `tade` infrastructure name and is connected to this GitHub repository; pushes to `main` deploy automatically. `vercel.json` copies the static app into `dist`, the only directory Vercel publishes.

The Supabase Auth **Site URL** and an allowed redirect URL are set to `https://talview-worklog.vercel.app/`. The former URL remains on the redirect allow list for compatibility. The browser uses only the Supabase publishable key. Keep service-role/secret keys in Supabase Edge Function secrets; never add them to this repository or Vercel's frontend build environment.

## Supabase setup

See [SUPABASE_SETUP.md](SUPABASE_SETUP.md) for the new-project details, Auth setup, initial admin, and lookup configuration. The existing booking/proctor Supabase project is separate and is not used by this app.

## Local preview

Serve the repository root with any static HTTP server, then open the served URL. For example, with Python installed:

```sh
python3 -m http.server 8080
```

## Proctor Planner

Enable **Proctor Planner** in a user's sidebar access under **Users → User creation**, then select **Planner** or **Proctor**. Planners manage requirements, assignments, and settings. Proctors see their own scheduled slots and can mark their own login. Match the proctor's email in Settings to their WorkLog account to link their schedule.

- **Work** lets you add one requirement with the form or upload several with the CSV template. Use one row per slot with separate Date and Time columns such as `23 Dec 26` and `01:00 PM` in IST. Existing CSV files with a combined Slot start IST column also work. Slash dates exported by Excel are read as month/day/year. The slot list and **View progress** show vendor mail, scheduling, and login confirmation at a glance.
- **Vendor sharing** offers **Split seats** and **Full total per vendor**. Opening a draft pre-fills the vendor contacts and copies Managed Services, records who opened it and when, and marks that vendor's request Shared. Send the draft from your email app.
- **Scheduling** shows who is assigned to each slot. Open **View / assign** to see their emails, search the directory and assign several people at once, add a proctor by email, or upload the proctor CSV. Vendor coverage is counted from assignments. A vendor can supply more than requested. Assignments above the slot's total require approval to increase the total, and both changes save together.
- **Login check** opens on in-progress and upcoming slots using the current time in IST. Use **Apply range** to review a specific window. Counts separate assigned, logged in, started and unconfirmed, upcoming, and unfilled seats. Confirm logins against individual assignments.
- **Dashboard** shows staffing, login rates, demand, utilisation, and coverage in 30-minute blocks. Select a count card to see its slots or assignments. The Inbox shows overdue login alerts while the planner has WorkLog open.
- **Data entries** exports filtered requirements or assignments to CSV or Excel. Use that table's export as the template for imports of up to 500 rows. Leave the first ID column blank for new rows. Assignment imports reference an existing requirement ID. Timestamps for sharing, receiving, and marking login are recorded by the app when those statuses change.
- **Settings** reads active customers from MS Tracker and Reporting Tracker and manages proctors and alert thresholds. Proctor emails are unique. Add emails to legacy proctors before assigning them. Tier 1 and Tier 2 Planners can manage vendor names and contact emails.

Slot dates and times in WorkLog and its exports are in IST. PostgreSQL rejects overlapping assignments and allows consecutive slots that share an endpoint. A private Realtime channel refreshes the planner after changes.
