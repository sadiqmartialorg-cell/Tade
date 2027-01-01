# Proctor Management rollout

Proctor Management uses the existing WorkLog sign-in and User Admin module selector. The migration registers the module with access off by default. It seeds the requested vendor organizations and introduces an external Vendor role. Create a Vendor account in Users, enable Proctor Management for that account, then link it to an active organization under **Proctor Management → Vendors**. Vendor contacts receive a separate notification preference and are separate from user accounts. Directory, certification and vendor configuration are available to module users with Tier 1, Tier 2, or User Admin access.

## Direct assignments

1. In **Requirements**, create and save the customer slot.
2. Open the requirement and select **Assign directly**. Search the eligible directory or select several people, then confirm the preview.
3. The assignment counts toward confirmed Talview coverage. The requirement may remain a draft if Talview is filling it internally.
4. A linked vendor sees its own confirmed proctor under **My requirements**, including for a draft that it was never invited to. Direct assignments consume no vendor nomination quota and create no invitation or invitation email.

For vendor nominations, use **Review & publish** and choose shared or fixed allocation. Talview confirms the nominations separately. Directory imports support a preview and repeated import by normalized email. A linked vendor can filter **Directory → Email status → Needs email**, click **Add email**, and save a work address. **Edit email** corrects individual addresses already on file. The directory hides email lists from vendors. Changing the proctor’s address retains their directory ID, eligibility, assignments and certifications. Vendor login addresses and notification recipients are managed separately in Users and Vendors.

## Local verification

Run the transaction-based suite with `psql -X -v ON_ERROR_STOP=1 -f supabase/tests/proctor_management.sql` on a disposable PostgreSQL database with the WorkLog schema and migration applied. The suite rolls back its synthetic changes. For the browser smoke test, copy WorkLog's HTML, CSS and JavaScript to a temporary directory, copy `supabase/tests/proctor_management_browser.js` to that directory as `synthetic-client.js`, and replace the Supabase import in the copied index with `./synthetic-client.js`. Open the copy with `?fixture=internal`. The test assigns one synthetic proctor, checks the recipient vendor view, and sets `data-pm-test="PASS"` on the page.

## Vendor workflow and payment review

Saving opens **Review & publish**. Select **Keep as draft** to return later. Publishing is a separate confirmation. For shared seats, multiple vendors can each propose the full target. Fixed quotas split the count. Track responses in the Requirements list.

Vendors can search the nomination row, select several people or download the certified template, delete unused rows and upload it for review. Keep the proctor ID column intact. Replacing someone before the slot releases the booking and creates a nomination for staff confirmation. Backing out releases coverage. The original decision stays in the roster and audit history.

History uses the slot's local date. Open **Monthly utilization** for assigned slots by proctor. Export the summary or individual assignments. Scheduled hours exclude missing end times, which are counted separately. Verify actual attendance against scheduling records before payment.

## Outbound email

Use Mailgun's US sending domain with its existing Cloudflare SPF and DKIM records. Set the domain sending key and verified sending subdomain as Supabase Edge secrets `WORKLOG_MAILGUN_KEY` and `WORKLOG_MAILGUN_DOMAIN`. Keep the key out of the frontend and repository.

Delivery stays off until an administrator sets `WORKLOG_MAILGUN_START` to an approved UTC activation time in ISO 8601 format. Use a new cutoff for each activation to exclude the backlog. Delete that secret to pause. On Publish the server commits the signed-in user’s allocation, then sends only the selected vendors’ invitations through Mailgun. Staff see acceptance, outstanding messages and missing contacts separately. Shared publication follows the same flow. Saving a draft and reviewing the vendor checklist send no invitations. The authenticated reminder job also runs as a fallback. A run can process up to three batches of ten eligible messages. Only active external vendor contacts with notifications enabled are eligible. The email queue shows provider acceptance. Check Mailgun Logs for delivery or an uncertain result before considering a resend. The scheduled job does not retry ambiguous submissions.

Each published requirement creates one message per external vendor. The To field lists that vendor's opted-in contacts together, so teammates can see one another’s addresses. Vendor invitations have no CC or BCC. Queuing snapshots the team, then the sender rechecks notification preferences before claiming the message. A contact added later receives future events only.

Publishing highlights the customer and local slot date and time in the introduction, with the vendor’s quota, certification and direct portal link. Only publishing a requirement generates vendor mail. Edits, quota changes, cancellations and all staffing decisions stay in the portal. The scheduler and manual retries can only deliver outstanding publication invitations for eligible open requirements. Failed messages need an explicit retry. A legacy queue entry marked grouped is represented by the combined message for that vendor and event.

## Daily Managed Services summary

Supabase Cron invokes the summary at 05:30 UTC (11:00 IST) daily. It covers the preceding IST calendar day’s published requirements and assignment decisions, including direct assignments, declines, unassignments and withdrawals of confirmed bookings. The recipient is managedservices@talview.com, with no CC or BCC. Quiet days receive an empty-activity summary. Session metadata reflects the portal at summary time.

The migration starts with today’s activity in tomorrow’s report. The unique report date prevents concurrent scheduler and fallback runs from sending an accepted summary again. Snapshots are retained for consistent retries. Definitively rejected requests can retry after 15 minutes, up to three attempts. Ambiguous delivery is held for review. The existing GitHub reminder job is a fallback after 11:00 IST.

The Cron token is generated in Supabase Vault and authorizes only the summary action. Browser roles cannot read the summary table or call the token verifier. The pg_net request queues are outside the exposed Data API schemas. Vendor contact preferences apply to the instant invitations.

## Controlled rollout

- Apply the migration to staging, deploy the two updated Edge functions and publish the matching frontend. Verify both a staff account and two separately linked vendor accounts with synthetic records.
- Directory CSV import is available. The Sheets import for legacy requirements, invitations, assignments and history still needs source exports, a field mapping and a reconciliation run. Continue using Sheets for live scheduling until the pilot and reconciliation are complete.
- Grant access to the pilot accounts individually. To roll back access, deactivate the module registry entry or revoke its grants and return the pilot group to Sheets. Keep the Proctor Management records for reconciliation.
- Vendor reminder and escalation jobs, recurring templates, response analytics, and WhatsApp reminders are future work.

## Batch publication

Review & publish opens as a full page after saving requirements. Saved drafts can also be selected together from the requirements table. Choose vendors once, then review each fixed requirement’s vendor quotas or share the full count with each selected vendor. Keeping drafts sends no email.

Publishing multiple requirements together sends one combined invitation per vendor with all slots, individual counts, dates and portal links. Separately published requirements remain separate messages. Each requirement retains its own invitation and audit trail. Delivery groups are claimed atomically and finished together, so concurrent sender lanes cannot duplicate accepted emails. Explicit retries include only the requested failed items. Existing accepted messages are never republished by this change.
