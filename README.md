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

- **Work** shows daily requirements and assignments, including slots that cross midnight. Bulk paste accepts lines such as `18 DEC 26 5:30 AM  2 Proctor required`. Set the customer and preview before saving.
- **Dashboard** shows staffing, login rates, demand, utilisation, and coverage in 30-minute blocks. The Inbox shows overdue login alerts while the planner has WorkLog open.
- **Data entries** exports filtered requirements or assignments to CSV or Excel. Use that table's export as the template for imports of up to 500 rows. Leave the first ID column blank for new rows. Assignment imports reference an existing requirement ID. Timestamps for sharing, receiving, and marking login are recorded by the app when those statuses change.
- **Settings** manages customers, proctors, and alert thresholds. The module starts with eight customers and ten internal proctors. A User Admin enables access per account.

Slot dates and times in WorkLog and its exports are in IST. PostgreSQL rejects overlapping assignments and allows consecutive slots that share an endpoint. A private Realtime channel refreshes the planner after changes.
