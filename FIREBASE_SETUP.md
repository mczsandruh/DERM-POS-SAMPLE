# Firebase setup

The POS uses Firebase Authentication and Cloud Firestore. Open it from Firebase Hosting (not as a `file://` page) so Firebase sign-in works.

## Prepare Firebase

1. In Firebase Console, create the **Cloud Firestore** database if it does not exist. Use Production mode and select the database location.
2. Email/Password sign-in should be enabled in **Authentication → Sign-in method**.
3. The included `firestore.rules` lets the verified primary owner see all sales and manage the shared service catalog. Approved co-owners can see their own sales and edit the shared catalog, but cannot update or delete sales. Patient profiles are shared clinic-wide among approved owners, while inventory stays scoped to the signed-in owner account. Sale creates and receipt-counter increments are validated by the rules.
4. To send approval emails, install Firebase's **Trigger Email from Firestore** extension (`firebase/firestore-send-email`). Configure it to watch the `mail` collection and provide your SMTP connection and sender address. Approval emails are queued when an owner is approved; delivery requires this extension and valid SMTP settings.
5. Sales are written directly from the signed-in client. Firestore rules scope each co-owner to their own records and validate the shape and ownership of new sales, but cannot verify client-calculated prices, discounts, or totals against the catalog. Only the primary owner can void or reset sales; full reset requires typing `RESET`.
6. Enable multi-factor authentication (2-Step Verification) for the primary owner's Google account. In Google Cloud Console, restrict the Firebase Web API key to the deployed Hosting domains and the Firebase APIs this app uses.
7. Configure Firebase App Check for the web app with reCAPTCHA Enterprise (or another supported web provider) in Firebase Console, then add the provider's site key and initialize App Check before using Firestore. Do not enforce App Check until the app is registering valid tokens. The app does not currently have a provisioned provider/site key.

## Previous POS data

The POS no longer reads, imports, or uploads previous local sales or JSON backups. Existing local records and backup files are not automatically deleted; keep them private and store them securely.

After deploying a bundled price-list update, the primary owner must sign in online once to replace the shared service catalog. This updates the active catalog only; completed sales remain unchanged. Prices listed in service descriptions as reference-only packages/add-ons do not affect checkout totals.

Inventory quantities and low-stock thresholds are managed manually and are not automatically deducted when a service is sold. Patient profiles are available from the **Patients** page in the same app, shared across branches, and store a name, phone number, and general notes. Selecting an active profile at checkout links that sale to its profile history. The page supports branch/recent-visit/archive filters, duplicate warnings, primary-owner duplicate merging, archive/restore, and CSV export. Historical sales are not automatically matched to profiles. Deploy the updated Firestore rules and indexes before using the shared patient registry. Profile notes are not intended for medical or treatment information.

## Deploy

From this folder in PowerShell, install and sign in to the Firebase CLI, then deploy the Hosting site, Firestore rules, and indexes:

```powershell
npm install --global firebase-tools
firebase login
firebase deploy --only firestore,hosting
```

The default site URL is `https://dermestetikatrial.firebaseapp.com` or `https://dermestetikatrial.web.app`. Hosting excludes Markdown, CSV, and JSON files and applies a content security policy and other security headers. If sign-in reports `API_KEY_INVALID`, open **Project settings → General → Your apps → Web app** in Firebase Console, copy the exact `apiKey` value, and replace `apiKey` in `firebase.js` before redeploying. On the sign-in page, choose **Create owner account**, enter a password, verify the owner email using the emailed link, then sign in. Use **Lock** when finished on a shared device; the app also signs out after 15 minutes without interaction.

The web app and Android app cache Firestore data locally. This can make previously loaded data available offline, but completing a sale still requires a connection because receipt numbers are allocated with a Firestore transaction. Do not treat cached data as an offline sale queue. History queries sales only when opened; the shared catalog updates live in both clients.

To add a co-owner for a branch, use a separate email/account for that branch. They create an account and verify the email. When they sign in, the app records an access request and keeps their verified session active while they wait. The main owner signs in, opens **Manage → Manage owner access**, and approves the request. The app queues an approval email; if the co-owner keeps the POS open, approval is also detected automatically and they are signed in without another login, with a confirmation popup. If they have closed the page, they can sign in as usual after approval. Sales are scoped to that account, while the main owner can see transactions from every owner account. CSV exports identify the branch by its owner account email; older records without an owner email are labeled **Main owner**. Existing sales without an owner ID remain visible only to the main owner. Approved co-owners can edit the shared service catalog. Do not approve unknown accounts.

The native Android app is also connected to the same Firebase project using its separate Android registration for package `com.dermestetika.pos` and `DermEstetikaAndroid/app/google-services.json`. It uses the same primary-owner and co-owner access rules and writes sales directly to Firestore. Open `DermEstetikaAndroid` in Android Studio and sync Gradle before building.
