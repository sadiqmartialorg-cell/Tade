# Proctor Management rollout

Proctor Management uses the existing WorkLog sign-in and User Admin module selector. The migration registers the module with access off by default. It seeds the requested vendor organizations and introduces an external Vendor role. Create a Vendor account in Users, enable Proctor Management for that account, then link it to an active organization under **Proctor Management → Vendors**. Vendor contacts receive a separate notification preference and are separate from user accounts. Directory, certification and vendor configuration are available to module users with Tier 1, Tier 2, or User Admin access.

## Direct assignments

1. In **Requirements**, create and save the customer slot.
2. Open the requirement and select **Assign directly**. Search the eligible directory or select several people, then confirm the preview.
3. The assignment counts toward confirmed Talview coverage. The requirement may remain a draft if Talview is filling it internally.
4. A linked vendor sees its own confirmed proctor under **My requirements**, including for a draft that it was never invited to. Direct assignments consume no vendor nomination quota and create no invitation or invitation email.

For vendor nominations, use **Preview & publish** and choose shared or fixed allocation. Talview confirms the nominations separately. Directory imports support a preview and repeated import by normalized email. A linked vendor can filter **Directory → Email status → Needs email**, click **Add email**, and save a work address. **Edit email** corrects individual addresses already on file. The directory hides email lists from vendors. Changing the proctor’s address retains their directory ID, eligibility, assignments and certifications. Vendor login addresses and notification recipients are managed separately in Users and Vendors.

## Local verification

Run the transaction-based suite with `psql -X -v ON_ERROR_STOP=1 -f supabase/tests/proctor_management.sql` on a disposable PostgreSQL database with the WorkLog schema and migration applied. The suite rolls back its synthetic changes. For the browser smoke test, copy WorkLog's HTML, CSS and JavaScript to a temporary directory, copy `supabase/tests/proctor_management_browser.js` to that directory as `synthetic-client.js`, and replace the Supabase import in the copied index with `./synthetic-client.js`. Open the copy with `?fixture=internal`. The test assigns one synthetic proctor, checks the recipient vendor view, and sets `data-pm-test="PASS"` on the page.

## Controlled rollout

- Apply the migration to staging, deploy the two updated Edge functions and publish the matching frontend. Verify both a staff account and two separately linked vendor accounts with synthetic records.
- Set up outbound delivery before depending on notification emails. The database creates a per-recipient queue and a missing-contact status. WorkLog has no existing outbound email transport to connect. A delivery worker still needs to supply the WorkLog URL, pass the event and recipient idempotency key to the approved provider, record delivery results, and retry safely.
- Directory CSV import is available. The Sheets import for legacy requirements, invitations, assignments and history still needs source exports, a field mapping and a reconciliation run. Continue using Sheets for live scheduling until the pilot and reconciliation are complete.
- Grant access to the pilot accounts individually. To roll back access, deactivate the module registry entry or revoke its grants and return the pilot group to Sheets. Keep the Proctor Management records for reconciliation.
- Vendor reminder and escalation jobs, recurring templates, response analytics, and WhatsApp reminders are future work.
