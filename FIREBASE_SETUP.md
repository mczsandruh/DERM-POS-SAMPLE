# Firebase setup

The POS uses Firebase Authentication and Cloud Firestore. Open it from Firebase Hosting (not as a `file://` page) so Firebase sign-in works.

## Prepare Firebase

1. In Firebase Console, create the **Cloud Firestore** database if it does not exist. Use Production mode and select the database location.
2. Email/Password sign-in should be enabled in **Authentication → Sign-in method**.
3. The included `firestore.rules` lets the verified primary owner see all sales and manage both branch catalogs. Approved co-owners can see their own sales and edit either branch catalog. Patient profiles and inventory are shared across approved owners. Direct client sale creation/update and receipt-counter writes are denied; the Cloud Functions own receipt creation, voiding, and stock deduction. The primary owner can still reset sales after typing `RESET`.
4. To send approval and digest emails, install Firebase's **Trigger Email from Firestore** extension (`firebase/firestore-send-email`). Configure it to watch the `mail` collection and provide your SMTP connection and sender address. Email delivery requires this extension and valid SMTP settings.
5. `completeSale` validates the current branch catalog and calculates prices, discounts, receipt numbers, and inventory deductions on the server. It can save a new patient profile in the same transaction. `voidSale` restores only stock actually deducted and records the reversal. The daily digest runs at 6:00 PM Asia/Manila and sends to `dermestetika.pos@gmail.com`; it skips days with no sales. Scheduled functions require the Firebase Blaze plan/Cloud Scheduler billing.
6. Enable multi-factor authentication (2-Step Verification) for the primary owner's Google account. In Google Cloud Console, restrict the Firebase Web API key to the deployed Hosting domains and the Firebase APIs this app uses.
7. Configure Firebase App Check for the web app with reCAPTCHA Enterprise (or another supported web provider) in Firebase Console, then add the provider's site key and initialize App Check before using Firestore. Do not enforce App Check until the app is registering valid tokens. The app does not currently have a provisioned provider/site key.

## Previous POS data

The POS no longer reads, imports, or uploads previous local sales or JSON backups. Existing local records and backup files are not automatically deleted; keep them private and store them securely.

After deploying a bundled price-list update, the primary owner must sign in online once to migrate the shared source catalog and active branch catalog. Completed sales remain unchanged. Prices listed in service descriptions as reference-only packages/add-ons do not affect checkout totals.

Catalog version upgrades are additive: new bundled categories and services are added, while existing branch prices, service edits, and inventory recipes are preserved. Update existing prices or recipes through the catalog editor rather than expecting a version bump to overwrite them.

Both POS branches use the same Firestore inventory pool and patient profiles. For each service, configure the whole-number quantities of inventory items it uses; stock is deducted when a sale is saved. If stock is short, checkout proceeds and the receipt dialog warns about the shortage; stock never becomes negative. Voiding a sale restores the quantity that was actually deducted. Checkout suggests existing profiles by name or phone, auto-links a unique exact phone match, and can save a new patient profile atomically with the sale. Inventory changes write `inventoryLogs` records for initial stock, manual quantity adjustments, sale deductions, void restorations, and item removals. Each branch has its own service catalog and receipts; catalog sections marked `(PASIG)` are copied to **DERM ESTETIKA FACE AND BODY CENTER**, and the other sections are copied to **DERM ESTETIKA PRIME** the first time each branch is opened. The original `appData/catalog` is retained as the source for this one-time split. Sales without branch fields are not rewritten and remain visible as **Unassigned / legacy** in Sales history. Selecting an active patient profile at checkout links the sale to its shared treatment history, which shows service, date, and branch without receipt totals. The Patients page supports branch/recent-visit/archive filters, duplicate warnings, primary-owner duplicate merging, archive/restore, and CSV export. Historical sales are not automatically matched to profiles. Deploy the updated Firestore rules before using branch catalogs or shared records. Profile notes are not intended for medical or treatment information.

## Deploy

From this folder in PowerShell, install and sign in to the Firebase CLI. The web checkout now requires the callable Functions to be deployed. Cloud Functions use the `asia-southeast1` region and Node.js 22.

**Do not deploy the restrictive rules or new web build to production until the Android app has also been migrated to call `completeSale` and `voidSale`.** The Android project was not available in this workspace, and its previous direct-to-Firestore sale writes would be rejected by these rules. No Firebase deployment has been run.

After both clients are ready, install Functions dependencies and deploy Functions, rules, and Hosting:

```powershell
npm.cmd install --global firebase-tools
npm.cmd --prefix functions install
npm.cmd run prepare:assets
firebase login
firebase deploy --only functions,firestore,hosting
```

For later web-only releases, after the backend is already deployed, `npm.cmd run deploy:hosting` refreshes the content-hashed cache versions and deploys Hosting only.

The default site URL is `https://dermestetikatrial.firebaseapp.com` or `https://dermestetikatrial.web.app`. Hosting excludes Markdown, CSV, JSON, Functions, scripts, and tests, and applies a content security policy and other security headers. If sign-in reports `API_KEY_INVALID`, open **Project settings → General → Your apps → Web app**, copy the exact `apiKey` value, and replace `apiKey` in `firebase.js` before redeploying. On the sign-in page, choose **Create owner account**, enter a password, verify the owner email using the emailed link, then sign in. Use **Lock** when finished on a shared device; the app also signs out after 15 minutes without interaction.

The web app caches Firestore data locally. Previously loaded data may be available offline, but completing a sale still requires a connection to the deployed Cloud Function. Do not treat cached data as an offline sale queue. The web app fetches its own HTML, JavaScript, and CSS network-first with cached offline fallback; Firebase CDN modules remain cache-first. Shared patient profiles and inventory update live, and today's sales remain live only while Sales history is open. Other history periods use one-shot queries.

To add a co-owner, use a separate email/account if needed. They create an account and verify the email. When they sign in, the app records an access request and keeps their verified session active while they wait. The main owner signs in, opens **Manage → Manage owner access**, and approves the request. The app queues an approval email; if the co-owner keeps the POS open, approval is also detected automatically. Approved accounts can switch between both POS branches and share the same inventory and patient profiles. Sales remain scoped to the account that created them; the main owner can see transactions from every owner account. CSV exports include both the owner account and branch. Do not approve unknown accounts.

The Android source is not present in this workspace. Before deploying the new Firestore rules, migrate the Android client to submit the same service IDs, selected options/add-ons, quantities, payment, patient, and discount inputs to the `completeSale` callable, and route voids through `voidSale`.
