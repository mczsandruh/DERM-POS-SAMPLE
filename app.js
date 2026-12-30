import { allocateDiscount, calculateTotals, roundMoney } from "./money-utils.mjs";
import { catalogVersion, defaultCategories, defaultCatalog } from "./catalog-data.mjs";
import { aggregateInventoryUsage, calculateInventoryDeduction } from "./inventory-usage.mjs";
import { auth, db, isPrimaryOwner, primaryOwnerEmail } from "./firebase.js";
import { createHistoryFeature } from "./history.js";
import { createInventoryFeature } from "./inventory.js";
import { createPatientsFeature } from "./patients.js";
import {
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signOut
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-auth.js";
import {
  collection,
  doc,
  deleteDoc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

(() => {
  let categories = [...defaultCategories];
  const staffStorageKey = "dermEstetikaLastStaff";
  const POS_BRANCHES = Object.freeze({
    prime: {
      id: "prime",
      name: "DERM ESTETIKA PRIME",
      receiptCode: "PRIME",
      isPasig: false
    },
    "face-body-center": {
      id: "face-body-center",
      name: "DERM ESTETIKA FACE AND BODY CENTER",
      receiptCode: "FBC",
      isPasig: true
    }
  });
  const $ = (selector) => document.querySelector(selector);
  const elements = {
    authScreen: $("#auth-screen"),
    authForm: $("#auth-form"),
    authEmail: $("#owner-email"),
    authPassword: $("#owner-password"),
    authMessage: $("#auth-message"),
    ownerAccessButton: $("#manage-owner-access-button"),
    manageServicesButton: $("#manage-services-button"),
    posRoot: $("#pos-root"),
    tabs: $("#category-tabs"),
    grid: $("#service-grid"),
    search: $("#service-search"),
    cartPanel: $("#cart-panel"),
    cartLines: $("#cart-lines"),
    customer: $("#customer-name"),
    staff: $("#staff-name"),
    phone: $("#customer-phone"),
    notes: $("#sale-notes"),
    patient: $("#sale-patient"),
    saleDate: $("#sale-date"),
    discountMode: $("#discount-mode"),
    discountValue: $("#discount-value"),
    cashReceived: $("#cash-received"),
    subtotal: $("#subtotal-value"),
    discountTotal: $("#discount-total"),
    total: $("#total-value"),
    change: $("#change-value"),
    cashRow: $("#cash-row"),
    complete: $("#complete-sale-button"),
    mobileCount: $("#mobile-item-count"),
    mobileTotal: $("#mobile-total"),
    serviceDialog: $("#service-dialog"),
    serviceChoices: $("#service-choice-groups"),
    toast: $("#toast"),
    historyDialog: $("#history-dialog"),
    receiptDialog: $("#receipt-dialog"),
    approvalDialog: $("#approval-dialog"),
    branchSelector: $("#branch-selector")
  };

  let activeCategory = categories[0];
  let activeService = null;
  let editingServiceId = null;
  let editingServiceOriginal = null;
  let catalogInventoryItems = [];
  let payment = "Cash";
  let cart = [];
  let sales = [];
  let catalog = defaultCatalog;
  let patientProfiles = [];
  let editingPatientId = null;
  let toastTimer;
  let appEventsBound = false;
  let activeUid = null;
  let activeBranchId = "prime";
  let catalogUnsubscribe = null;
  let activeOwnerUnsubscribe = null;
  let idleLockTimer = null;
  let historyLoadId = 0;
  let creatingOwnerAccount = false;
  let pendingApprovalUid = null;
  let pendingApprovalUnsubscribe = null;
  let approvalNoticePending = false;
  let authStateListenerStarted = false;
  let localPreviewBackHandler = null;
  let localInventoryBackHandler = null;

  function localDateString(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function resetIdleLockTimer() {
    window.clearTimeout(idleLockTimer);
    if (!activeUid) return;
    idleLockTimer = window.setTimeout(async () => {
      if (!auth.currentUser || !activeUid) return;
      try {
        await signOut(auth);
        setAuthMessage("You were signed out after 15 minutes of inactivity.");
      } catch (error) {
        showToast(`Could not lock the POS after inactivity: ${firebaseErrorMessage(error)}`);
      }
    }, 15 * 60 * 1000);
  }

  function formatMoney(amount) {
    const value = Number.isFinite(Number(amount)) ? Number(amount) : 0;
    return `₱${new Intl.NumberFormat("en-PH", { maximumFractionDigits: 2 }).format(value)}`;
  }

  function showToast(message) {
    elements.toast.textContent = message;
    elements.toast.classList.add("on");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => elements.toast.classList.remove("on"), 2600);
  }

  function isValidCatalogService(service) {
    return Boolean(
      service
      && typeof service.id === "string"
      && typeof service.name === "string"
      && service.name.trim()
      && categories.includes(service.category)
      && Number.isFinite(service.price)
      && service.price >= 0
      && typeof service.description === "string"
      && (service.oldPrice === undefined || (Number.isFinite(service.oldPrice) && service.oldPrice >= 0))
      && (service.optionLabel === undefined || typeof service.optionLabel === "string")
      && (service.optionRequired === undefined || typeof service.optionRequired === "boolean")
      && (service.options === undefined || (Array.isArray(service.options) && service.options.every((option) => typeof option === "string")))
      && (service.addOns === undefined || (Array.isArray(service.addOns) && service.addOns.every((addOn) =>
        addOn && typeof addOn.id === "string" && typeof addOn.name === "string"
        && Number.isFinite(addOn.price) && addOn.price >= 0
      )))
      && (service.inventoryUsage === undefined || (Array.isArray(service.inventoryUsage) && service.inventoryUsage.every((usage) =>
        usage && typeof usage.inventoryItemId === "string"
        && typeof usage.name === "string"
        && typeof usage.unit === "string"
        && Number.isSafeInteger(usage.quantity) && usage.quantity > 0
      )))
    );
  }

  function catalogServiceSignature(service) {
    return JSON.stringify({
      id: service.id,
      category: service.category,
      name: service.name,
      price: service.price,
      oldPrice: service.oldPrice ?? null,
      description: service.description,
      optionLabel: service.optionLabel ?? null,
      optionRequired: service.optionRequired ?? false,
      options: service.options || [],
      addOns: (service.addOns || []).map((addOn) => ({
        id: addOn.id,
        name: addOn.name,
        price: addOn.price
      })),
      inventoryUsage: (service.inventoryUsage || []).map((usage) => ({
        inventoryItemId: usage.inventoryItemId,
        name: usage.name,
        unit: usage.unit,
        quantity: usage.quantity
      }))
    });
  }

  function sanitizeCatalog(rawServices) {
    if (!Array.isArray(rawServices)) return { services: [], invalidCount: 1 };
    const services = [];
    const ids = new Set();
    rawServices.forEach((service, index) => {
      const candidate = service && typeof service === "object" && !service.id
        ? { ...service, id: `legacy-${index}` }
        : service;
      if (!isValidCatalogService(candidate) || ids.has(candidate.id)) return;
      ids.add(candidate.id);
      services.push(candidate);
    });
    return { services, invalidCount: rawServices.length - services.length };
  }

  function serviceId() {
    return `service-${crypto.randomUUID()}`;
  }

  function branchForId(branchId = activeBranchId) {
    return POS_BRANCHES[branchId] || POS_BRANCHES.prime;
  }

  function branchCatalogRef(branchId = activeBranchId) {
    return doc(db, "appData", `catalog-${branchId}`);
  }

  function catalogEntryIsPasig(entry) {
    return [entry?.category, entry?.name]
      .some((value) => typeof value === "string" && value.toLocaleUpperCase().includes("(PASIG)"));
  }

  function splitCatalogForBranch(source, branch) {
    const sourceCategories = Array.isArray(source.categories) ? source.categories : defaultCategories;
    const sourceServices = Array.isArray(source.services) ? source.services : [];
    const services = sourceServices.filter((service) => catalogEntryIsPasig(service) === branch.isPasig);
    const categories = sourceCategories.filter((category) =>
      (typeof category === "string" && category.toLocaleUpperCase().includes("(PASIG)")) === branch.isPasig
    );
    for (const service of services) {
      if (typeof service?.category === "string" && !categories.includes(service.category)) {
        categories.push(service.category);
      }
    }
    return { categories, services };
  }

  function updateBranchLabels() {
    const branch = branchForId();
    $("#register-branch-label").textContent = `${branch.name} · Choose a service and build the current sale.`;
    const activeHistoryOption = $("#history-branch-filter option[value='active']");
    if (activeHistoryOption) activeHistoryOption.textContent = `Current branch — ${branch.name}`;
  }

  async function loadCloudData(user, branchId = activeBranchId) {
    if (catalogUnsubscribe) {
      catalogUnsubscribe();
      catalogUnsubscribe = null;
    }
    const catalogRef = doc(db, "appData", "catalog");
    const initialCatalog = await getDoc(catalogRef);
    if (!initialCatalog.exists()) {
      if (initialCatalog.metadata.fromCache) {
        throw new Error("The shared catalog is not available in the offline cache. Connect and try again.");
      }
      if (!isPrimaryOwner(user)) {
        throw new Error("The main owner must set up the shared service catalog first.");
      }
      await runTransaction(db, async (transaction) => {
        const snapshot = await transaction.get(catalogRef);
        if (!snapshot.exists()) {
          transaction.set(catalogRef, {
            catalogVersion,
            categories: defaultCategories,
            services: defaultCatalog
          });
        }
      });
    } else if (!initialCatalog.metadata.fromCache) {
      const initialData = initialCatalog.data();
      const existingCatalogVersion = Number.isInteger(initialData.catalogVersion)
        ? initialData.catalogVersion
        : 0;
      if (existingCatalogVersion < catalogVersion && isPrimaryOwner(user)) {
        await runTransaction(db, async (transaction) => {
          const snapshot = await transaction.get(catalogRef);
          const currentVersion = Number.isInteger(snapshot.data()?.catalogVersion)
            ? snapshot.data().catalogVersion
            : 0;
          if (!snapshot.exists() || currentVersion >= catalogVersion) return;
          transaction.update(catalogRef, {
            catalogVersion,
            categories: defaultCategories,
            services: defaultCatalog
          });
        });
        showToast("The shared source catalog was replaced with the current price list.");
      } else {
        const currentServices = initialData.services;
        const currentCategories = initialData.categories;
        const needsMigration = Array.isArray(currentServices) && currentServices.some((service) =>
          service && typeof service === "object"
          && !isValidCatalogService(service)
          && isValidCatalogService({ ...service, id: service.id || "pending-id" })
        );
        if (needsMigration || !Array.isArray(currentCategories)) {
          await runTransaction(db, async (transaction) => {
            const snapshot = await transaction.get(catalogRef);
            const current = snapshot.data()?.services;
            if (!Array.isArray(current)) return;
            let changed = false;
            const migrated = current.map((service) => {
              if (!needsMigration) return service;
              if (!service || typeof service !== "object"
                || !isValidCatalogService({ ...service, id: service.id || "pending-id" })
                || (typeof service.id === "string" && service.id)) return service;
              changed = true;
              return { ...service, id: serviceId() };
            });
            const updates = {};
            if (changed) updates.services = migrated;
            if (!Array.isArray(snapshot.data()?.categories)) updates.categories = defaultCategories;
            if (Object.keys(updates).length) transaction.update(catalogRef, updates);
          });
        }
      }
    }

    const branch = branchForId(branchId);
    const activeCatalogRef = branchCatalogRef(branchId);
    const existingBranchCatalog = await getDoc(activeCatalogRef);
    if (!existingBranchCatalog.exists()) {
      if (existingBranchCatalog.metadata.fromCache) {
        throw new Error(`The ${branch.name} catalog is not available in the offline cache. Connect and try again.`);
      }
      await runTransaction(db, async (transaction) => {
        const [branchSnapshot, sourceSnapshot] = await Promise.all([
          transaction.get(activeCatalogRef),
          transaction.get(catalogRef)
        ]);
        if (branchSnapshot.exists()) return;
        if (!sourceSnapshot.exists()) throw new Error("The shared service catalog is missing.");
        const source = sourceSnapshot.data();
        transaction.set(activeCatalogRef, {
          catalogVersion: Number.isInteger(source.catalogVersion) ? source.catalogVersion : catalogVersion,
          ...splitCatalogForBranch(source, branch)
        });
      });
    } else if (!existingBranchCatalog.metadata.fromCache && isPrimaryOwner(user)) {
      const currentVersion = Number.isInteger(existingBranchCatalog.data().catalogVersion)
        ? existingBranchCatalog.data().catalogVersion
        : 0;
      if (currentVersion < catalogVersion) {
        await runTransaction(db, async (transaction) => {
          const snapshot = await transaction.get(activeCatalogRef);
          const storedVersion = Number.isInteger(snapshot.data()?.catalogVersion)
            ? snapshot.data().catalogVersion
            : 0;
          if (!snapshot.exists() || storedVersion >= catalogVersion) return;
          transaction.update(activeCatalogRef, {
            catalogVersion,
            ...splitCatalogForBranch({ categories: defaultCategories, services: defaultCatalog }, branch)
          });
        });
        showToast(`${branch.name} catalog was replaced with the current price list.`);
      }
    }

    await new Promise((resolve, reject) => {
      let firstSnapshot = true;
      catalogUnsubscribe = onSnapshot(activeCatalogRef, (snapshot) => {
        if (!snapshot.exists()) {
          if (firstSnapshot && !snapshot.metadata.fromCache) {
            firstSnapshot = false;
            reject(new Error(`The ${branch.name} catalog is missing.`));
          }
          return;
        }
        const data = snapshot.data();
        const nextCategories = Array.isArray(data.categories)
          ? [...new Set(data.categories.filter((category) => typeof category === "string" && category.trim()).map((category) => category.trim()))]
          : defaultCategories;
        categories = nextCategories.length ? nextCategories : defaultCategories;
        if (!categories.includes(activeCategory)) activeCategory = categories[0];
        const { services, invalidCount } = sanitizeCatalog(data.services);
        catalog = services;
        if (invalidCount > 0) {
          showToast(`${invalidCount} invalid catalog entr${invalidCount === 1 ? "y was" : "ies were"} skipped.`);
        }
        renderTabs();
        populateCategorySelect();
        renderServices();
        if ($("#catalog-dialog").open) {
          renderCatalogManager();
          renderCategoryManager();
        }
        if (firstSnapshot) {
          firstSnapshot = false;
          resolve();
        }
      }, (error) => {
        if (firstSnapshot) reject(error);
        else showToast(`Catalog updates stopped: ${firebaseErrorMessage(error)}`);
      });
    });
  }

  async function loadPatientProfiles() {
    if (!auth.currentUser) return;
    const snapshot = await getDocs(collection(db, "patientProfiles"));
    patientProfiles = snapshot.docs
      .map((profile) => ({ ...profile.data(), id: profile.id }))
      .filter((profile) => typeof profile.name === "string" && typeof profile.phone === "string")
      .sort((left, right) => left.name.localeCompare(right.name));
    renderPatientSelector();
    renderPatientList();
  }

  function renderPatientSelector() {
    const selectedId = elements.patient.value;
    elements.patient.replaceChildren();
    const walkIn = document.createElement("option");
    walkIn.value = "";
    walkIn.textContent = "Walk-in / no linked profile";
    elements.patient.append(walkIn);
    patientProfiles.forEach((profile) => {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = profile.phone ? `${profile.name} · ${profile.phone}` : profile.name;
      elements.patient.append(option);
    });
    elements.patient.value = patientProfiles.some((profile) => profile.id === selectedId) ? selectedId : "";
  }

  function showPatientForm(profile = null) {
    editingPatientId = profile?.id || null;
    $("#patient-name").value = profile?.name || "";
    $("#patient-phone").value = profile?.phone || "";
    $("#patient-notes").value = profile?.notes || "";
    $("#patient-form").hidden = false;
    $("#new-patient-button").hidden = true;
    $("#patient-history").hidden = true;
    $("#patient-list").hidden = true;
    $("#patient-name").focus();
  }

  function hidePatientForm() {
    editingPatientId = null;
    $("#patient-form").reset();
    $("#patient-form").hidden = true;
    $("#new-patient-button").hidden = false;
    $("#patient-list").hidden = false;
  }

  function renderPatientList() {
    const list = $("#patient-list");
    if (!list) return;
    list.replaceChildren();
    const search = $("#patient-search")?.value.trim().toLocaleLowerCase() || "";
    const matches = patientProfiles.filter((profile) =>
      `${profile.name} ${profile.phone} ${profile.notes || ""}`.toLocaleLowerCase().includes(search)
    );
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "sub";
      empty.textContent = search ? "No patients match your search." : "No patient profiles yet.";
      list.append(empty);
      return;
    }
    matches.forEach((profile) => {
      const row = document.createElement("div");
      row.className = "catalog-service";
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = profile.name;
      const meta = document.createElement("span");
      meta.textContent = [profile.phone, profile.notes].filter(Boolean).join(" · ") || "No contact details";
      details.append(name, meta);
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn catalog-edit";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => showPatientForm(profile));
      const history = document.createElement("button");
      history.type = "button";
      history.className = "btn catalog-edit";
      history.textContent = "Sales";
      history.addEventListener("click", () => showPatientHistory(profile));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn catalog-delete";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => deletePatientProfile(profile));
      actions.append(edit, history, remove);
      row.append(details, actions);
      list.append(row);
    });
  }

  async function showPatientHistory(profile) {
    const history = $("#patient-history");
    history.hidden = false;
    history.replaceChildren();
    const heading = document.createElement("h4");
    heading.textContent = `Sales for ${profile.name}`;
    const loading = document.createElement("p");
    loading.className = "sub";
    loading.textContent = "Loading linked sales...";
    history.append(heading, loading);
    try {
      const snapshot = await getDocs(query(
        collection(db, "sales"),
        where("ownerUid", "==", auth.currentUser.uid),
        where("patientId", "==", profile.id)
      ));
      const records = snapshot.docs
        .map((sale) => ({ ...sale.data(), id: sale.id }))
        .sort((left, right) => String(right.timestamp || "").localeCompare(String(left.timestamp || "")));
      history.replaceChildren(heading);
      if (!records.length) {
        const empty = document.createElement("p");
        empty.className = "sub";
        empty.textContent = "No sales are linked to this profile yet.";
        history.append(empty);
        return;
      }
      const list = document.createElement("div");
      list.className = "catalog-service-list";
      records.forEach((sale) => {
        const row = document.createElement("div");
        row.className = "catalog-service";
        const details = document.createElement("div");
        const receipt = document.createElement("strong");
        receipt.textContent = sale.receiptNo || "Sale";
        const meta = document.createElement("span");
        const items = (Array.isArray(sale.items) ? sale.items : [])
          .map((item) => `${item.name} × ${item.quantity}`)
          .join(", ");
        meta.textContent = `${sale.date || ""} · ${items}${sale.status === "void" ? " · VOIDED" : ""}`;
        details.append(receipt, meta);
        const total = document.createElement("strong");
        total.textContent = `${sale.status === "void" ? "VOID · " : ""}${formatMoney(Number(sale.total) || 0)}`;
        row.append(details, total);
        list.append(row);
      });
      history.append(list);
    } catch (error) {
      history.replaceChildren(heading);
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Linked sales could not be loaded: ${firebaseErrorMessage(error)}`;
      history.append(message);
    }
  }

  async function savePatientProfile(event) {
    event.preventDefault();
    const name = $("#patient-name").value.trim();
    const phone = $("#patient-phone").value.trim();
    const notes = $("#patient-notes").value.trim();
    if (!name) {
      showToast("Enter the patient's name.");
      return;
    }
    const existing = patientProfiles.find((profile) => profile.id === editingPatientId);
    const profileRef = existing
      ? doc(db, "patientProfiles", existing.id)
      : doc(collection(db, "patientProfiles"));
    try {
      const profileData = {
        ownerUid: auth.currentUser.uid,
        name,
        phone,
        notes,
        updatedAt: serverTimestamp()
      };
      if (existing) await updateDoc(profileRef, profileData);
      else await setDoc(profileRef, { ...profileData, createdAt: serverTimestamp() });
    } catch (error) {
      showToast(`Patient profile could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    const savedProfile = { ...(existing || {}), id: profileRef.id, name, phone, notes };
    patientProfiles = [...patientProfiles.filter((profile) => profile.id !== savedProfile.id), savedProfile]
      .sort((left, right) => left.name.localeCompare(right.name));
    renderPatientSelector();
    if (elements.patient.value === savedProfile.id) {
      elements.customer.value = savedProfile.name;
      elements.phone.value = savedProfile.phone;
    }
    renderPatientList();
    hidePatientForm();
    showToast(existing ? "Patient profile updated." : "Patient profile created.");
  }

  async function deletePatientProfile(profile) {
    if (!window.confirm(`Delete ${profile.name}'s profile? Existing sales remain saved, but this profile's linked history will no longer be available.`)) return;
    try {
      await deleteDoc(doc(db, "patientProfiles", profile.id));
    } catch (error) {
      showToast(`Patient profile could not be deleted: ${firebaseErrorMessage(error)}`);
      return;
    }
    patientProfiles = patientProfiles.filter((candidate) => candidate.id !== profile.id);
    renderPatientSelector();
    renderPatientList();
    $("#patient-history").hidden = true;
    showToast("Patient profile deleted.");
  }

  async function showPatientDialog() {
    $("#patient-search").value = "";
    hidePatientForm();
    $("#patient-history").hidden = true;
    $("#patients-dialog").showModal();
    try {
      await loadPatientProfiles();
    } catch (error) {
      $("#patient-list").replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Patient profiles could not be loaded: ${firebaseErrorMessage(error)}`;
      $("#patient-list").append(message);
    }
  }

  function setAuthMessage(message) {
    elements.authMessage.textContent = message;
  }

  function firebaseErrorMessage(error) {
    if (error.code === "auth/invalid-api-key"
      || error.code?.includes("api-key-not-valid")
      || error.code === "auth/api-key-not-valid.-please-pass-a-valid-api-key") {
      return "Firebase Authentication is not configured with a valid Web API key. Replace apiKey in firebase.js with the Web API key from Firebase Console, then redeploy.";
    }
    if (error.code === "permission-denied") {
      return "Firestore blocked access. Deploy the provided Firestore security rules, then try again.";
    }
    if (error.code === "failed-precondition") {
      return "Firestore needs a required index or setup. Deploy the included Firestore rules and indexes, then try again.";
    }
    if (error.code === "unavailable" || error.code === "not-found") {
      return "Firestore is not ready. Create the database in Firebase Console, then reload.";
    }
    if (error.code === "auth/invalid-credential" || error.code === "auth/wrong-password"
      || error.code === "auth/user-not-found") {
      return "Sign-in failed. Check the email and password, or create the account.";
    }
    if (error.code === "auth/email-already-in-use") {
      return "An account already exists for that email. Sign in or use Forgot password.";
    }
    if (error.code === "auth/weak-password") {
      return "Use a password with at least 6 characters.";
    }
    if (error.code === "auth/unauthorized-domain") {
      return "This website domain is not authorized in Firebase Authentication.";
    }
    return error.message || "Firebase request failed. Check your connection and Firebase setup.";
  }

  function setAuthBusy(busy) {
    elements.authForm.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
    elements.authEmail.disabled = busy;
    elements.authPassword.disabled = busy;
  }

  function getAuthEmail() {
    const email = elements.authEmail.value.trim().toLowerCase();
    elements.authEmail.value = email;
    if (!elements.authEmail.checkValidity()) {
      elements.authEmail.reportValidity();
      return null;
    }
    return email;
  }

  function stopWatchingOwnerApproval() {
    if (pendingApprovalUnsubscribe) pendingApprovalUnsubscribe();
    pendingApprovalUnsubscribe = null;
    pendingApprovalUid = null;
  }

  async function requestOwnerApproval(user) {
    const ownerRef = doc(db, "owners", user.uid);
    const ownerSnapshot = await getDoc(ownerRef);
    if (ownerSnapshot.exists()
      && ownerSnapshot.data().email?.toLowerCase() === user.email.toLowerCase()) {
      stopWatchingOwnerApproval();
      return true;
    }

    const requestRef = doc(db, "ownerRequests", user.uid);
    const requestSnapshot = await getDoc(requestRef);
    if (!requestSnapshot.exists()) {
      await setDoc(requestRef, {
        email: user.email,
        requestedAt: serverTimestamp()
      });
    }

    setAuthMessage("Your account is waiting for approval from the main owner.");
    elements.authPassword.value = "";
    if (pendingApprovalUid !== user.uid) {
      stopWatchingOwnerApproval();
      pendingApprovalUid = user.uid;
      pendingApprovalUnsubscribe = onSnapshot(ownerRef, (snapshot) => {
        if (auth.currentUser?.uid !== user.uid
          || !snapshot.exists()
          || snapshot.data().email?.toLowerCase() !== user.email.toLowerCase()) return;

        stopWatchingOwnerApproval();
        approvalNoticePending = true;
        handleAuthState(user);
      }, (error) => {
        if (pendingApprovalUid !== user.uid) return;
        stopWatchingOwnerApproval();
        setAuthMessage(`Could not check approval status: ${firebaseErrorMessage(error)}`);
      });
    }
    return false;
  }

  async function handleAuthState(user) {
    if (isLocalPreviewHost() && window.location.hash === "#patients-demo") {
      showLocalPatientPreview();
      return;
    }
    if (isLocalPreviewHost() && window.location.hash === "#inventory-demo") {
      showLocalInventoryPreview();
      return;
    }
    if (!user) {
      stopWatchingOwnerApproval();
      activeUid = null;
      activeBranchId = "prime";
      elements.branchSelector.value = activeBranchId;
      elements.branchSelector.disabled = false;
      updateBranchLabels();
      elements.ownerAccessButton.hidden = true;
      elements.manageServicesButton.hidden = false;
      elements.posRoot.hidden = true;
      elements.authScreen.hidden = false;
      elements.authPassword.value = "";
      sales = [];
      patientsFeature.clear();
      inventoryFeature.clear();
      catalog = defaultCatalog;
      if (catalogUnsubscribe) catalogUnsubscribe();
      catalogUnsubscribe = null;
      if (activeOwnerUnsubscribe) activeOwnerUnsubscribe();
      activeOwnerUnsubscribe = null;
      window.clearTimeout(idleLockTimer);
      if (appEventsBound) resetDraft(false);
      else cart = [];
      return;
    }
    if (!user.emailVerified) {
      if (creatingOwnerAccount) return;
      await signOut(auth);
      setAuthMessage(`Verify ${user.email} using the link in your email, then sign in again.`);
      return;
    }
    if (activeUid === user.uid && !elements.posRoot.hidden) return;

    setAuthBusy(true);
    setAuthMessage("Loading branch services and shared records...");
    try {
      if (!isPrimaryOwner(user) && !(await requestOwnerApproval(user))) return;
      await loadCloudData(user);
      await patientsFeature.loadPatientProfiles();
      activeUid = user.uid;
      elements.branchSelector.value = activeBranchId;
      updateBranchLabels();
      if (!isPrimaryOwner(user)) {
        const ownerRef = doc(db, "owners", user.uid);
        activeOwnerUnsubscribe = onSnapshot(ownerRef, async (snapshot) => {
          if (activeUid !== user.uid || snapshot.metadata.fromCache || (snapshot.exists()
            && snapshot.data().email?.toLowerCase() === user.email.toLowerCase())) return;
          if (activeOwnerUnsubscribe) activeOwnerUnsubscribe();
          activeOwnerUnsubscribe = null;
          try {
            await signOut(auth);
            setAuthMessage("Your owner access was revoked.");
          } catch (error) {
            showToast(`Access was revoked, but the POS could not lock: ${firebaseErrorMessage(error)}`);
          }
        }, (error) => {
          if (activeUid === user.uid) {
            showToast(`Owner access status could not be checked: ${firebaseErrorMessage(error)}`);
          }
        });
      }
      elements.ownerAccessButton.hidden = !isPrimaryOwner(user);
      elements.manageServicesButton.hidden = false;
      elements.authScreen.hidden = true;
      elements.posRoot.hidden = false;
      elements.authPassword.value = "";
      if (!appEventsBound) {
        bindEvents();
        appEventsBound = true;
      }
      resetIdleLockTimer();
      renderAppRoute();
      renderTabs();
      renderServices();
      renderCart();
      setAuthMessage("");
      if (approvalNoticePending) {
        approvalNoticePending = false;
        elements.approvalDialog.showModal();
      }
    } catch (error) {
      await signOut(auth);
      elements.ownerAccessButton.hidden = true;
      elements.manageServicesButton.hidden = false;
      setAuthMessage(firebaseErrorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  }

  function isLocalPreviewHost() {
    return ["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
  }

  function startAuthStateListener() {
    if (authStateListenerStarted) return;
    onAuthStateChanged(auth, handleAuthState);
    authStateListenerStarted = true;
  }

  function showLocalPatientPreview() {
    elements.authScreen.hidden = true;
    elements.posRoot.hidden = false;
    elements.posRoot.classList.add("preview-mode");
    document.querySelector(".app").hidden = true;
    $("#open-cart-button").hidden = true;
    $("#patients-page").hidden = false;
    $("#patients-page").classList.remove("patient-detail-open");

    if (localPreviewBackHandler) {
      $("#patient-register-button").removeEventListener("click", localPreviewBackHandler);
    }
    $("#patient-preview-banner")?.remove();
    const banner = document.createElement("p");
    banner.id = "patient-preview-banner";
    banner.className = "patient-preview-banner";
    banner.textContent = "Fictional sample profile · local preview only · nothing is saved.";
    $("#patients-page").prepend(banner);

    $("#patients-new-button").hidden = true;
    $("#patient-export-button").hidden = true;
    $("#patient-register-button").textContent = "Back to sign in";
    $("#patient-register-button").addEventListener("click", localPreviewBackHandler = () => {
      $("#patient-register-button").removeEventListener("click", localPreviewBackHandler);
      localPreviewBackHandler = null;
      $("#patient-preview-banner").remove();
      $("#patients-page").hidden = true;
      $("#patients-page").classList.remove("patient-detail-open");
      $("#patients-new-button").hidden = false;
      $("#patient-export-button").hidden = false;
      $("#patient-register-button").textContent = "Back to register";
      elements.posRoot.classList.remove("preview-mode");
      document.querySelectorAll(".patient-filters input, .patient-filters select")
        .forEach((control) => { control.disabled = false; });
      $("#patient-table-container").replaceChildren();
      $("#patient-detail-sales").replaceChildren();
      $("#patient-detail-contact").replaceChildren();
      $("#patient-detail-content").hidden = true;
      $("#patient-detail-empty").hidden = false;
      elements.posRoot.hidden = true;
      elements.authScreen.hidden = false;
      setAuthMessage("");
      window.location.hash = "";
      startAuthStateListener();
    });

    document.querySelectorAll(".patient-filters input, .patient-filters select")
      .forEach((control) => { control.disabled = true; });
    $("#patient-metric-active").textContent = "2";
    $("#patient-metric-recent").textContent = "2";
    $("#patient-metric-visits").textContent = "2";
    $("#patient-detail-empty").hidden = true;
    $("#patient-detail-content").hidden = false;
    $("#patient-detail-name").textContent = "Jamie Santos";
    $("#patient-detail-status").textContent = "Active";
    $("#patient-detail-status").className = "patient-status";
    $("#patient-detail-visits").textContent = "8";
    $("#patient-detail-last-visit").textContent = "Dec 18, 2026";
    $("#patient-detail-actions").replaceChildren();
    $("#patient-detail-contact").replaceChildren();
    for (const [label, value] of [
      ["Phone", "0917 123 4567"],
      ["Branch visits", "DERM ESTETIKA PRIME, DERM ESTETIKA FACE AND BODY CENTER"]
    ]) {
      const field = document.createElement("div");
      field.className = "patient-detail-field";
      const heading = document.createElement("span");
      heading.textContent = label;
      const content = document.createElement("p");
      content.textContent = value;
      field.append(heading, content);
      $("#patient-detail-contact").append(field);
    }
    $("#patient-detail-notes").textContent = "Prefers morning appointments. Contact by SMS.";

    const table = document.createElement("table");
    table.className = "patient-table";
    const header = document.createElement("tr");
    ["Name", "Phone", "Last visit", "Visits"].forEach((label) => {
      const cell = document.createElement("th");
      cell.textContent = label;
      header.append(cell);
    });
    const head = document.createElement("thead");
    head.append(header);
    const body = document.createElement("tbody");
    [
      ["Jamie Santos", "0917 123 4567", "Dec 18, 2026", "8"],
      ["Morgan Reyes", "0928 555 0142", "Nov 27, 2026", "3"]
    ].forEach((values, index) => {
      const row = document.createElement("tr");
      if (!index) row.className = "selected";
      values.forEach((value) => {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      });
      body.append(row);
    });
    table.append(head, body);
    $("#patient-table-container").replaceChildren(table);
    $("#patient-result-count").textContent = "2 patients";

    const treatments = [
      "Dec 18, 2026 · DERM ESTETIKA PRIME · Facial treatment × 1",
      "Nov 20, 2026 · DERM ESTETIKA FACE AND BODY CENTER · Skin care service × 1"
    ];
    const salesList = $("#patient-detail-sales");
    salesList.replaceChildren();
    const salesHeading = document.createElement("h3");
    salesHeading.textContent = "Treatment history";
    salesList.append(salesHeading);
    treatments.forEach((description) => {
      const row = document.createElement("article");
      row.className = "patient-sale-row";
      const details = document.createElement("div");
      const metadata = document.createElement("span");
      metadata.textContent = description;
      details.append(metadata);
      row.append(details);
      salesList.append(row);
    });
  }

  function showLocalInventoryPreview() {
    elements.authScreen.hidden = true;
    elements.posRoot.hidden = false;
    elements.posRoot.classList.add("preview-mode");
    elements.posRoot.classList.add("inventory-preview-mode");
    document.querySelector(".app").hidden = true;
    $("#open-cart-button").hidden = true;
    $("#patients-page").hidden = true;
    $("#inventory-preview-page").hidden = false;

    const backButton = $("#inventory-preview-back-button");
    if (localInventoryBackHandler) {
      backButton.removeEventListener("click", localInventoryBackHandler);
    }
    backButton.addEventListener("click", localInventoryBackHandler = () => {
      backButton.removeEventListener("click", localInventoryBackHandler);
      localInventoryBackHandler = null;
      $("#inventory-preview-page").hidden = true;
      elements.posRoot.classList.remove("preview-mode");
      elements.posRoot.classList.remove("inventory-preview-mode");
      elements.posRoot.hidden = true;
      elements.authScreen.hidden = false;
      setAuthMessage("");
      window.location.hash = "";
      startAuthStateListener();
    });
  }

  function initializeAuth() {
    const localPreviewAvailable = isLocalPreviewHost();
    elements.authEmail.value = "";
    elements.authForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = getAuthEmail();
      if (!email) return;
      setAuthBusy(true);
      setAuthMessage("");
      try {
        await setPersistence(auth, browserSessionPersistence);
        await signInWithEmailAndPassword(auth, email, elements.authPassword.value);
      } catch (error) {
        setAuthMessage(firebaseErrorMessage(error));
      } finally {
        setAuthBusy(false);
      }
    });
    $("#create-owner-account").addEventListener("click", async () => {
      const email = getAuthEmail();
      if (!email) return;
      if (elements.authPassword.value.length < 6) {
        setAuthMessage("Enter a password with at least 6 characters to create the owner account.");
        return;
      }
      setAuthBusy(true);
      setAuthMessage("");
      creatingOwnerAccount = true;
      try {
        await setPersistence(auth, browserSessionPersistence);
        const credential = await createUserWithEmailAndPassword(auth, email, elements.authPassword.value);
        await sendEmailVerification(credential.user);
        await signOut(auth);
        setAuthMessage(`A verification link was sent to ${email}. Verify the address before signing in.`);
      } catch (error) {
        if (auth.currentUser && !auth.currentUser.emailVerified) await signOut(auth);
        setAuthMessage(firebaseErrorMessage(error));
      } finally {
        creatingOwnerAccount = false;
        setAuthBusy(false);
      }
    });
    $("#reset-owner-password").addEventListener("click", async () => {
      const email = getAuthEmail();
      if (!email) return;
      setAuthBusy(true);
      setAuthMessage("");
      try {
        await sendPasswordResetEmail(auth, email);
        setAuthMessage(`Password reset instructions were sent to ${email}.`);
      } catch (error) {
        setAuthMessage(firebaseErrorMessage(error));
      } finally {
        setAuthBusy(false);
      }
    });
    if (localPreviewAvailable && window.location.hash === "#patients-demo") {
      showLocalPatientPreview();
      return;
    }
    if (localPreviewAvailable && window.location.hash === "#inventory-demo") {
      showLocalInventoryPreview();
      return;
    }
    startAuthStateListener();
  }

  function renderCatalogManager() {
    const list = $("#catalog-service-list");
    list.replaceChildren();
    catalog.forEach((service) => {
      const row = document.createElement("div");
      row.className = "catalog-service";
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = service.name;
      const meta = document.createElement("span");
      meta.textContent = `${service.category} · ${formatMoney(service.price)}`;
      details.append(name, meta);
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn catalog-edit";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => showCatalogForm(service.id));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn catalog-delete";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => deleteCatalogService(service.id));
      actions.append(edit, remove);
      row.append(details, actions);
      list.append(row);
    });
  }

  function populateCategorySelect(selectedCategory) {
    const categorySelect = $("#catalog-category");
    const selected = selectedCategory || categorySelect.value;
    categorySelect.replaceChildren();
    categories.forEach((category) => {
      const option = document.createElement("option");
      option.value = category;
      option.textContent = category;
      categorySelect.append(option);
    });
    if (categories.includes(selected)) categorySelect.value = selected;
  }

  function renderCategoryManager() {
    const list = $("#category-list");
    list.replaceChildren();
    categories.forEach((category) => {
      const row = document.createElement("div");
      row.className = "catalog-service";
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = category;
      const serviceCount = catalog.filter((service) => service.category === category).length;
      const meta = document.createElement("span");
      meta.textContent = `${serviceCount} ${serviceCount === 1 ? "service" : "services"}`;
      details.append(name, meta);

      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn catalog-edit";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => editCategory(category));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn catalog-delete";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => removeCategory(category));
      actions.append(edit, remove);
      row.append(details, actions);
      list.append(row);
    });
  }

  async function addCategory() {
    const name = window.prompt("Category name");
    if (name === null) return;
    const normalized = name.trim();
    if (!normalized) {
      showToast("Enter a category name.");
      return;
    }
    if (categories.some((category) => category.toLocaleLowerCase() === normalized.toLocaleLowerCase())) {
      showToast("That category already exists.");
      return;
    }
    await updateCategories([...categories, normalized], "Category added");
  }

  async function editCategory(category) {
    const name = window.prompt("Rename category", category);
    if (name === null) return;
    const normalized = name.trim();
    if (!normalized) {
      showToast("Enter a category name.");
      return;
    }
    if (normalized === category) return;
    if (categories.some((candidate) => candidate !== category && candidate.toLocaleLowerCase() === normalized.toLocaleLowerCase())) {
      showToast("That category already exists.");
      return;
    }
    await renameCategory(category, normalized);
  }

  async function updateCategories(nextCategories, successMessage) {
    try {
      await runTransaction(db, async (transaction) => {
        const catalogRef = branchCatalogRef();
        const snapshot = await transaction.get(catalogRef);
        const current = snapshot.data()?.categories;
        if (!Array.isArray(current) || JSON.stringify(current) !== JSON.stringify(categories)) {
          throw new Error("Categories changed while you were editing. Refresh the catalog and try again.");
        }
        transaction.update(catalogRef, { categories: nextCategories });
      });
    } catch (error) {
      showToast(`Category changes could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    showToast(successMessage);
  }

  async function renameCategory(oldName, newName) {
    try {
      await runTransaction(db, async (transaction) => {
        const catalogRef = branchCatalogRef();
        const snapshot = await transaction.get(catalogRef);
        const data = snapshot.data();
        const currentCategories = data?.categories;
        const currentServices = data?.services;
        if (!Array.isArray(currentCategories) || JSON.stringify(currentCategories) !== JSON.stringify(categories)) {
          throw new Error("Categories changed while you were editing. Refresh the catalog and try again.");
        }
        if (!Array.isArray(currentServices)) throw new Error("This branch's service catalog is invalid.");
        const nextCategories = currentCategories.map((category) => category === oldName ? newName : category);
        const nextServices = currentServices.map((service) =>
          service?.category === oldName ? { ...service, category: newName } : service
        );
        transaction.update(catalogRef, { categories: nextCategories, services: nextServices });
      });
    } catch (error) {
      showToast(`Category could not be renamed: ${firebaseErrorMessage(error)}`);
      return;
    }
    showToast(`Category renamed to ${newName}`);
  }

  async function removeCategory(category) {
    const inUse = catalog.some((service) => service.category === category);
    if (inUse) {
      showToast("Move or delete services in this category before removing it.");
      return;
    }
    if (categories.length <= 1) {
      showToast("The catalog must keep at least one category.");
      return;
    }
    if (!window.confirm(`Delete the "${category}" category?`)) return;
    await updateCategories(categories.filter((candidate) => candidate !== category), `${category} deleted`);
  }

  async function deleteCatalogService(id) {
    if (catalog.length <= 1) {
      showToast("The catalog must keep at least one service.");
      return;
    }
    const service = catalog.find((candidate) => candidate.id === id);
    if (!service) return;
    if (!window.confirm(`Delete "${service.name}" from ${branchForId().name}?`)) return;

    try {
      await runTransaction(db, async (transaction) => {
        const catalogRef = branchCatalogRef();
        const snapshot = await transaction.get(catalogRef);
        const current = snapshot.data()?.services;
        if (!Array.isArray(current)) throw new Error("This branch's service catalog is invalid.");
        const currentService = current.find((candidate) => candidate?.id === id);
        if (!currentService || catalogServiceSignature(currentService) !== catalogServiceSignature(service)) {
          throw new Error("This service changed while you were editing the catalog. Refresh and try again.");
        }
        const nextCatalog = current.filter((candidate) => candidate?.id !== id);
        if (nextCatalog.length === current.length) throw new Error("This service was already changed by another owner. Refresh and try again.");
        if (nextCatalog.filter(isValidCatalogService).length === 0) {
          throw new Error("The catalog must keep at least one valid service.");
        }
        transaction.update(catalogRef, { services: nextCatalog });
      });
    } catch (error) {
      showToast(`Service could not be deleted: ${firebaseErrorMessage(error)}`);
      return;
    }
    showToast(`${service.name} deleted`);
  }

  async function renderOwnerRequests() {
    const list = $("#owner-request-list");
    const approvedList = $("#approved-owner-list");
    for (const container of [list, approvedList]) {
      container.replaceChildren();
      const loading = document.createElement("p");
      loading.className = "sub";
      loading.textContent = "Loading...";
      container.append(loading);
    }

    try {
      const [requests, owners] = await Promise.all([
        getDocs(collection(db, "ownerRequests")),
        getDocs(collection(db, "owners"))
      ]);
      list.replaceChildren();
      approvedList.replaceChildren();
      if (requests.empty) {
        const empty = document.createElement("p");
        empty.className = "sub";
        empty.textContent = "There are no pending owner requests.";
        list.append(empty);
      }

      requests.docs.forEach((request) => {
        const { email } = request.data();
        if (typeof email !== "string" || !email) return;

        const row = document.createElement("div");
        row.className = "catalog-service";
        const details = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = email;
        const meta = document.createElement("span");
        meta.textContent = "Waiting for approval";
        details.append(name, meta);

        const approve = document.createElement("button");
        approve.type = "button";
        approve.className = "btn catalog-edit";
        approve.textContent = "Approve";
        approve.addEventListener("click", async () => {
          approve.disabled = true;
          try {
            const batch = writeBatch(db);
            batch.set(doc(db, "owners", request.id), {
              email,
              approvedAt: serverTimestamp()
            });
            batch.delete(request.ref);
            await batch.commit();
            try {
              await setDoc(doc(collection(db, "mail")), {
                ownerUid: request.id,
                to: email,
                message: {
                  subject: "Your Derm Estetika POS account is approved",
                  text: "Good news! The main owner has approved your Derm Estetika POS account. You can now sign in. If the POS page is still open, it should sign you in automatically."
                }
              });
              showToast(`Owner approved. Approval email queued for ${email}.`);
            } catch (emailError) {
              showToast(`Owner approved, but the approval email could not be queued: ${firebaseErrorMessage(emailError)}`);
            }
            await renderOwnerRequests();
          } catch (error) {
            approve.disabled = false;
            showToast(`Owner access could not be approved: ${firebaseErrorMessage(error)}`);
          }
        });

        const reject = document.createElement("button");
        reject.type = "button";
        reject.className = "btn catalog-delete";
        reject.textContent = "Reject";
        reject.addEventListener("click", async () => {
          if (!window.confirm(`Reject the access request from ${email}?`)) return;
          reject.disabled = true;
          try {
            await deleteDoc(request.ref);
            await renderOwnerRequests();
            showToast(`Access request from ${email} rejected.`);
          } catch (error) {
            reject.disabled = false;
            showToast(`Owner request could not be rejected: ${firebaseErrorMessage(error)}`);
          }
        });

        const actions = document.createElement("div");
        actions.className = "catalog-actions";
        actions.append(approve, reject);
        row.append(details, actions);
        list.append(row);
      });

      const coOwners = owners.docs.filter((owner) =>
        typeof owner.data().email === "string"
        && owner.data().email.toLowerCase() !== primaryOwnerEmail
      );
      if (!coOwners.length) {
        const empty = document.createElement("p");
        empty.className = "sub";
        empty.textContent = "There are no approved co-owners.";
        approvedList.append(empty);
      }
      coOwners.forEach((owner) => {
        const { email } = owner.data();
        const row = document.createElement("div");
        row.className = "catalog-service";
        const details = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = email;
        const meta = document.createElement("span");
        meta.textContent = "Approved";
        details.append(name, meta);

        const revoke = document.createElement("button");
        revoke.type = "button";
        revoke.className = "btn catalog-delete";
        revoke.textContent = "Revoke";
        revoke.addEventListener("click", async () => {
          if (!window.confirm(`Revoke POS access for ${email}?`)) return;
          revoke.disabled = true;
          try {
            await deleteDoc(owner.ref);
            await renderOwnerRequests();
            showToast(`Access revoked for ${email}.`);
          } catch (error) {
            revoke.disabled = false;
            showToast(`Owner access could not be revoked: ${firebaseErrorMessage(error)}`);
          }
        });
        row.append(details, revoke);
        approvedList.append(row);
      });
    } catch (error) {
      list.replaceChildren();
      approvedList.replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Access requests could not be loaded: ${firebaseErrorMessage(error)}`;
      list.append(message);
      approvedList.append(message.cloneNode(true));
    }
  }

  function addCatalogInventoryUsageRow(usage = {}) {
    const container = $("#catalog-inventory-usage");
    const row = document.createElement("div");
    row.className = "catalog-inventory-usage-row";
    const itemSelect = document.createElement("select");
    itemSelect.setAttribute("aria-label", "Inventory item used by this service");
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose inventory item";
    itemSelect.append(placeholder);
    catalogInventoryItems.forEach((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name} (${item.quantity} ${item.unit} in stock)`;
      itemSelect.append(option);
    });
    if (usage.inventoryItemId && !catalogInventoryItems.some((item) => item.id === usage.inventoryItemId)) {
      const missing = document.createElement("option");
      missing.value = usage.inventoryItemId;
      missing.textContent = `${usage.name || "Missing inventory item"} (not found)`;
      itemSelect.append(missing);
    }
    itemSelect.value = usage.inventoryItemId || "";
    const quantity = document.createElement("input");
    quantity.type = "number";
    quantity.min = "1";
    quantity.step = "1";
    quantity.value = String(usage.quantity || 1);
    quantity.setAttribute("aria-label", "Quantity used per service");
    const quantityLabel = document.createElement("label");
    quantityLabel.className = "catalog-inventory-usage-quantity";
    quantityLabel.textContent = "Qty / service";
    quantityLabel.append(quantity);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn catalog-delete";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      row.remove();
      if (!container.children.length && !catalogInventoryItems.length) {
        const empty = document.createElement("p");
        empty.className = "sub";
        empty.textContent = "Add inventory items before setting service usage.";
        container.append(empty);
      }
    });
    row.append(itemSelect, quantityLabel, remove);
    container.append(row);
  }

  function renderCatalogInventoryUsage(usage = []) {
    const container = $("#catalog-inventory-usage");
    container.replaceChildren();
    if (!catalogInventoryItems.length && !usage.length) {
      const empty = document.createElement("p");
      empty.className = "sub";
      empty.textContent = "Add inventory items before setting service usage.";
      container.append(empty);
      return;
    }
    usage.forEach(addCatalogInventoryUsageRow);
  }

  function readCatalogInventoryUsage() {
    const rows = [...$("#catalog-inventory-usage").querySelectorAll(".catalog-inventory-usage-row")];
    const usage = [];
    const itemIds = new Set();
    for (let index = 0; index < rows.length; index += 1) {
      const itemId = rows[index].querySelector("select").value;
      const quantity = Number(rows[index].querySelector("input").value);
      const item = catalogInventoryItems.find((candidate) => candidate.id === itemId);
      if (!item) {
        showToast(`Choose an existing inventory item or remove supply row ${index + 1}.`);
        return null;
      }
      if (!Number.isSafeInteger(quantity) || quantity <= 0) {
        showToast(`Enter a whole-number quantity greater than zero for ${item.name}.`);
        return null;
      }
      if (itemIds.has(item.id)) {
        showToast(`Add ${item.name} only once and combine its quantity.`);
        return null;
      }
      itemIds.add(item.id);
      usage.push({
        inventoryItemId: item.id,
        name: item.name,
        unit: item.unit,
        quantity
      });
    }
    return usage;
  }

  async function showCatalogForm(id) {
    const form = $("#catalog-service-form");
    const service = id === null ? null : catalog.find((candidate) => candidate.id === id);
    if (id !== null && !service) {
      showToast("That service changed or was removed. Refresh the catalog and try again.");
      return;
    }
    try {
      const inventorySnapshot = await getDocs(collection(db, "inventoryItems"));
      catalogInventoryItems = inventorySnapshot.docs
        .map((item) => ({ ...item.data(), id: item.id }))
        .filter((item) => typeof item.name === "string" && typeof item.unit === "string"
          && Number.isSafeInteger(item.quantity));
    } catch (error) {
      showToast(`Inventory items could not be loaded: ${firebaseErrorMessage(error)}`);
      return;
    }
    editingServiceId = id;
    editingServiceOriginal = service ? catalogServiceSignature(service) : null;
    $("#catalog-dialog-title").textContent = service ? "Edit service" : "Add service";
    $("#catalog-dialog-description").textContent = service
      ? "Update the service details, price, options, add-ons or supply usage."
      : "Set up a service with its price, selectable options, add-ons and supply usage.";
    $("#catalog-service-list").hidden = true;
    $("#new-service-button").hidden = true;
    $("#category-manager").hidden = true;
    $(".catalog-done").hidden = true;
    form.hidden = false;
    $("#catalog-name").value = service?.name || "";
    $("#catalog-category").value = service?.category || activeCategory;
    $("#catalog-price").value = service ? String(service.price) : "";
    $("#catalog-old-price").value = service?.oldPrice === undefined ? "" : String(service.oldPrice);
    $("#catalog-description").value = service?.description || "";
    $("#catalog-option-label").value = service?.optionLabel || "";
    $("#catalog-options").value = service?.options?.join("\n") || "";
    $("#catalog-option-required").checked = Boolean(service?.optionRequired);
    $("#catalog-addons").value = service?.addOns?.map((addOn) => `${addOn.name} | ${addOn.price}`).join("\n") || "";
    renderCatalogInventoryUsage(service?.inventoryUsage || []);
    $("#add-catalog-inventory-usage").disabled = catalogInventoryItems.length === 0;
    $("#catalog-name").focus();
  }

  function hideCatalogForm() {
    $("#catalog-service-form").hidden = true;
    $("#catalog-service-list").hidden = false;
    $("#new-service-button").hidden = false;
    $("#category-manager").hidden = false;
    $(".catalog-done").hidden = false;
    $("#catalog-dialog-title").textContent = "Manage services";
    $("#catalog-dialog-description").textContent = "Add, edit or delete services. Changes are shared with all approved owners.";
    editingServiceId = null;
    editingServiceOriginal = null;
    renderCatalogManager();
    renderCategoryManager();
  }

  async function saveCatalogService(event) {
    event.preventDefault();
    const name = $("#catalog-name").value.trim();
    const price = Number($("#catalog-price").value);
    const oldPriceInput = $("#catalog-old-price").value.trim();
    const oldPrice = oldPriceInput ? Number(oldPriceInput) : undefined;
    const options = $("#catalog-options").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    const addOnLines = $("#catalog-addons").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    if (!name || !Number.isFinite(price) || price < 0
      || (oldPrice !== undefined && (!Number.isFinite(oldPrice) || oldPrice < 0))) {
      showToast("Enter a service name and valid non-negative prices.");
      return;
    }
    const inventoryUsage = readCatalogInventoryUsage();
    if (inventoryUsage === null) return;
    const addOns = [];
    for (let index = 0; index < addOnLines.length; index += 1) {
      const separator = addOnLines[index].lastIndexOf("|");
      const addOnName = addOnLines[index].slice(0, separator).trim();
      const addOnPriceText = addOnLines[index].slice(separator + 1).trim();
      const addOnPrice = Number(addOnPriceText);
      if (separator < 1 || !addOnName || !addOnPriceText || !Number.isFinite(addOnPrice) || addOnPrice < 0) {
        showToast(`Check add-on line ${index + 1}. Use: name | price.`);
        return;
      }
      addOns.push({ id: `addon-${index + 1}`, name: addOnName, price: addOnPrice });
    }
    const serviceIdToSave = editingServiceId || serviceId();
    const service = {
      id: serviceIdToSave,
      category: $("#catalog-category").value,
      name,
      price,
      description: $("#catalog-description").value.trim()
    };
    if (oldPrice !== undefined) service.oldPrice = oldPrice;
    if (options.length) {
      service.optionLabel = $("#catalog-option-label").value.trim() || "Options";
      service.options = options;
      service.optionRequired = $("#catalog-option-required").checked;
    }
    if (addOns.length) service.addOns = addOns;
    if (inventoryUsage.length) service.inventoryUsage = inventoryUsage;

    const originalId = editingServiceId;
    const originalSignature = editingServiceOriginal;
    try {
      await runTransaction(db, async (transaction) => {
        const catalogRef = branchCatalogRef();
        const snapshot = await transaction.get(catalogRef);
        const current = snapshot.data()?.services;
        if (!Array.isArray(current)) throw new Error("This branch's service catalog is invalid.");
        const nextCatalog = [...current];
        if (originalId === null) {
          nextCatalog.push(service);
        } else {
          const currentIndex = nextCatalog.findIndex((candidate) => candidate?.id === originalId);
          if (currentIndex < 0) throw new Error("This service was removed by another owner. Refresh the catalog and try again.");
          if (catalogServiceSignature(nextCatalog[currentIndex]) !== originalSignature) {
            throw new Error("This service changed while you were editing the catalog. Refresh and try again.");
          }
          nextCatalog[currentIndex] = service;
        }
        transaction.update(catalogRef, { services: nextCatalog });
      });
    } catch (error) {
      showToast(`Service changes could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    hideCatalogForm();
    showToast(`${name} saved`);
  }

  function renderTabs() {
    elements.tabs.replaceChildren();
    for (const category of categories) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "tab";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(activeCategory === category));
      tab.textContent = category;
      tab.addEventListener("click", () => {
        activeCategory = category;
        renderTabs();
        renderServices();
      });
      elements.tabs.append(tab);
    }
  }

  function createServiceCard(service) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "item";
    card.setAttribute("aria-label", `Add ${service.name}, ${formatMoney(service.price)}`);

    const category = document.createElement("span");
    category.className = "tag";
    category.textContent = service.category;
    const name = document.createElement("span");
    name.className = "nm";
    name.textContent = service.name;
    const description = document.createElement("span");
    description.className = "ds";
    description.textContent = service.description;
    const price = document.createElement("span");
    price.className = "pr";
    price.append(document.createTextNode(formatMoney(service.price)));
    if (service.oldPrice) {
      const oldPrice = document.createElement("s");
      oldPrice.textContent = formatMoney(service.oldPrice);
      price.append(oldPrice);
    }

    card.append(category, name, description, price);
    card.addEventListener("click", () => openServiceOptions(service));
    return card;
  }

  function renderServices() {
    const query = elements.search.value.trim().toLocaleLowerCase();
    const matches = catalog.filter((service) => {
      const categoryMatches = query || service.category === activeCategory;
      const textMatches = !query || `${service.name} ${service.description} ${service.category}`.toLocaleLowerCase().includes(query);
      return categoryMatches && textMatches;
    });

    elements.grid.replaceChildren();
    if (!matches.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No services match your search.";
      elements.grid.append(empty);
      return;
    }
    for (const service of matches) elements.grid.append(createServiceCard(service));
  }

  function addChoiceGroup(container, title, choices, type, groupName, required) {
    const heading = document.createElement("div");
    heading.className = "grp";
    heading.textContent = title;
    const options = document.createElement("div");
    options.className = "opts";
    const values = type === "radio" && !required
      ? [{ value: "", label: "No selection" }, ...choices]
      : choices;

    values.forEach((choice, index) => {
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = type;
      input.name = groupName;
      input.value = choice.value;
      input.checked = type === "radio" && !required && index === 0;
      label.append(input, document.createTextNode(choice.label));
      options.append(label);
    });
    container.append(heading, options);
  }

  function openServiceOptions(service) {
    if (!service.options?.length && !service.addOns?.length) {
      addToCart(service, [], []);
      return;
    }

    activeService = service;
    $("#service-dialog-title").textContent = service.name;
    $("#service-dialog-description").textContent = service.description;
    elements.serviceChoices.replaceChildren();

    if (service.options?.length) {
      const choices = service.options.map((value) => ({ value, label: value }));
      addChoiceGroup(
        elements.serviceChoices,
        service.optionLabel || "Options",
        choices,
        "radio",
        "service-option",
        Boolean(service.optionRequired)
      );
    }
    if (service.addOns?.length) {
      const choices = service.addOns.map((addOn) => ({
        value: addOn.id,
        label: `${addOn.name} + ${formatMoney(addOn.price)}`
      }));
      addChoiceGroup(elements.serviceChoices, "Add-ons", choices, "checkbox", "service-addon", false);
    }
    elements.serviceDialog.showModal();
  }

  function addToCart(service, options, addOns) {
    const addOnSignature = (values) => values
      .map((addOn) => `${addOn.id}:${addOn.name}:${addOn.price}`)
      .sort()
      .join("|");
    const existing = cart.find((item) =>
      item.service.name === service.name
      && item.service.price === service.price
      && item.options.join("|") === options.join("|")
      && addOnSignature(item.addOns) === addOnSignature(addOns)
    );
    if (existing) existing.quantity += 1;
    else cart.push({ service, options, addOns, quantity: 1 });
    renderCart();
    showToast(`${service.name} added`);
  }

  function selectedOptions() {
    const selected = elements.serviceChoices.querySelector('input[name="service-option"]:checked');
    return selected?.value ? [selected.value] : [];
  }

  function confirmAddService() {
    if (!activeService) return;
    const options = selectedOptions();
    if (activeService.optionRequired && options.length === 0) {
      showToast("Choose an option to continue.");
      return;
    }
    const selectedIds = new Set(
      [...elements.serviceChoices.querySelectorAll('input[name="service-addon"]:checked')].map((input) => input.value)
    );
    const addOns = (activeService.addOns || []).filter((addOn) => selectedIds.has(addOn.id));
    addToCart(activeService, options, addOns);
    elements.serviceDialog.close();
    activeService = null;
  }

  function unitPrice(item) {
    return item.service.price + item.addOns.reduce((sum, addOn) => sum + addOn.price, 0);
  }

  function subtotal() {
    return cart.reduce((sum, item) => sum + unitPrice(item) * item.quantity, 0);
  }

  function currentTotals() {
    return calculateTotals(subtotal(), elements.discountValue.value, elements.discountMode.value);
  }

  function createCartLine(item) {
    const line = document.createElement("article");
    line.className = "line";

    const title = document.createElement("span");
    title.className = "t";
    title.textContent = item.service.name;
    const amount = document.createElement("span");
    amount.className = "a";
    amount.textContent = formatMoney(unitPrice(item) * item.quantity);
    line.append(title, amount);

    const details = [...item.options, ...item.addOns.map((addOn) => `+ ${addOn.name}`)];
    if (details.length) {
      const detail = document.createElement("span");
      detail.className = "o";
      detail.textContent = details.join(" · ");
      line.append(detail);
    }

    const controls = document.createElement("div");
    controls.className = "qty";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.textContent = "−";
    minus.setAttribute("aria-label", `Decrease ${item.service.name} quantity`);
    const quantity = document.createElement("span");
    quantity.textContent = String(item.quantity);
    const plus = document.createElement("button");
    plus.type = "button";
    plus.textContent = "+";
    plus.setAttribute("aria-label", `Increase ${item.service.name} quantity`);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "rm";
    remove.textContent = "Remove";

    minus.addEventListener("click", () => {
      item.quantity -= 1;
      if (item.quantity <= 0) cart = cart.filter((candidate) => candidate !== item);
      renderCart();
    });
    plus.addEventListener("click", () => {
      item.quantity += 1;
      renderCart();
    });
    remove.addEventListener("click", () => {
      cart = cart.filter((candidate) => candidate !== item);
      renderCart();
    });
    controls.append(minus, quantity, plus, remove);
    line.append(controls);
    return line;
  }

  function renderCart() {
    elements.cartLines.replaceChildren();
    if (!cart.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No services yet. Tap a service to start a sale.";
      elements.cartLines.append(empty);
    } else {
      for (const item of cart) elements.cartLines.append(createCartLine(item));
    }
    renderTotals();
  }

  function renderTotals() {
    const values = currentTotals();
    const cash = Math.max(0, Number(elements.cashReceived.value) || 0);
    elements.subtotal.textContent = formatMoney(values.subtotal);
    elements.discountTotal.textContent = `−${formatMoney(values.discount)}`;
    elements.total.textContent = formatMoney(values.total);
    elements.change.textContent = formatMoney(Math.max(cash - values.total, 0));
    elements.cashRow.classList.toggle("on", payment === "Cash");
    document.querySelectorAll("[data-payment]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.payment === payment));
    });
    const cashReady = payment !== "Cash" || cash >= values.total;
    elements.complete.disabled = cart.length === 0 || !cashReady;
    const count = cart.reduce((sum, item) => sum + item.quantity, 0);
    elements.mobileCount.textContent = `${count} ${count === 1 ? "item" : "items"}`;
    elements.mobileTotal.textContent = formatMoney(values.total);
  }

  function hasDraft() {
    return cart.length > 0
      || elements.customer.value.trim() !== ""
      || elements.phone.value.trim() !== ""
      || elements.notes.value.trim() !== ""
      || elements.discountValue.value.trim() !== ""
      || elements.discountMode.value !== "amount"
      || elements.cashReceived.value.trim() !== ""
      || elements.saleDate.value !== localDateString()
      || payment !== "Cash";
  }

  function resetDraft(announce = true) {
    cart = [];
    elements.patient.value = "";
    elements.customer.value = "";
    elements.phone.value = "";
    elements.notes.value = "";
    elements.discountValue.value = "";
    elements.cashReceived.value = "";
    elements.saleDate.value = localDateString();
    elements.discountMode.value = "amount";
    payment = "Cash";
    renderCart();
    if (announce) showToast("Current sale reset. Completed sales are still saved.");
  }

  async function switchBranch(branchId) {
    if (!POS_BRANCHES[branchId] || branchId === activeBranchId || !auth.currentUser) return;
    const previousBranchId = activeBranchId;
    if (elements.serviceDialog.open || $("#catalog-dialog").open) {
      elements.branchSelector.value = previousBranchId;
      showToast("Close the service dialog before switching POS branches.");
      return;
    }
    if (hasDraft() && !window.confirm("Switching branches will clear the unsaved current sale. Continue?")) {
      elements.branchSelector.value = previousBranchId;
      return;
    }

    const previousCatalog = catalog;
    const previousCategories = categories;
    const previousActiveCategory = activeCategory;
    resetDraft(false);
    activeBranchId = branchId;
    elements.branchSelector.disabled = true;
    elements.search.disabled = true;
    elements.grid.inert = true;
    elements.tabs.inert = true;
    elements.branchSelector.value = branchId;
    elements.search.value = "";
    catalog = [];
    categories = [];
    renderTabs();
    renderServices();
    updateBranchLabels();

    try {
      await loadCloudData(auth.currentUser, branchId);
      historyFeature.updateSalesHistory();
      showToast(`${branchForId().name} POS is ready.`);
    } catch (error) {
      if (catalogUnsubscribe) catalogUnsubscribe();
      catalogUnsubscribe = null;
      activeBranchId = previousBranchId;
      catalog = previousCatalog;
      categories = previousCategories;
      activeCategory = previousActiveCategory;
      elements.branchSelector.value = previousBranchId;
      renderTabs();
      renderServices();
      updateBranchLabels();
      let recoveryMessage = "";
      try {
        await loadCloudData(auth.currentUser, previousBranchId);
      } catch (recoveryError) {
        recoveryMessage = ` Previous catalog could not be reloaded: ${firebaseErrorMessage(recoveryError)}`;
      }
      showToast(`Could not switch POS branch: ${firebaseErrorMessage(error)}.${recoveryMessage}`);
    } finally {
      elements.branchSelector.disabled = false;
      elements.search.disabled = false;
      elements.grid.inert = false;
      elements.tabs.inert = false;
      renderCart();
    }
  }

  async function completeSale() {
    if (!cart.length) return;
    const totals = currentTotals();
    const cash = Math.max(0, Number(elements.cashReceived.value) || 0);
    if (payment === "Cash" && cash < totals.total) {
      showToast("Enter enough cash to complete the sale.");
      return;
    }
    let inventoryUsage;
    try {
      inventoryUsage = aggregateInventoryUsage(cart);
    } catch (error) {
      showToast(error.message);
      return;
    }

    const now = new Date();
    const saleBranchId = activeBranchId;
    const saleBranch = branchForId(saleBranchId);
    const saleId = doc(collection(db, "sales")).id;
    const tendered = payment === "Cash" ? cash : totals.total;
    const saleData = {
      ownerUid: auth.currentUser.uid,
      ownerEmail: auth.currentUser.email || "",
      branchId: saleBranchId,
      branchName: saleBranch.name,
      timestamp: now.toISOString(),
      date: elements.saleDate.value || localDateString(now),
      time: new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Manila",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      }).format(now),
      customer: elements.customer.value.trim() || "Walk-in",
      phone: elements.phone.value.trim(),
      patientId: elements.patient.value,
      staff: elements.staff.value.trim(),
      notes: elements.notes.value.trim(),
      payment,
      subtotal: roundMoney(totals.subtotal),
      discount: roundMoney(totals.discount),
      total: roundMoney(totals.total),
      tendered: roundMoney(tendered),
      change: roundMoney(Math.max(tendered - totals.total, 0)),
      items: cart.map((item) => {
        const price = roundMoney(unitPrice(item));
        return {
          name: item.service.name,
          serviceId: item.service.id,
          category: item.service.category,
          options: [...item.options, ...item.addOns.map((addOn) => `+ ${addOn.name}`)].join("; "),
          quantity: item.quantity,
          unitPrice: price,
          lineTotal: roundMoney(price * item.quantity)
        };
      })
    };

    elements.complete.disabled = true;
    elements.branchSelector.disabled = true;
    try {
      await runTransaction(db, async (transaction) => {
        const counterRef = doc(db, "appData", `receiptCounter-${saleBranchId}`);
        const inventoryRefs = inventoryUsage.map((usage) => doc(db, "inventoryItems", usage.inventoryItemId));
        const [counterSnapshot, ...inventorySnapshots] = await Promise.all([
          transaction.get(counterRef),
          ...inventoryRefs.map((inventoryRef) => transaction.get(inventoryRef))
        ]);
        const lastNumber = counterSnapshot.exists()
          ? Number(counterSnapshot.data().lastNumber) || 0
          : 0;
        const number = lastNumber + 1;
        const receiptNo = `DE-${saleBranch.receiptCode}-${localDateString(now).replace(/-/g, "")}-${String(number).padStart(3, "0")}`;
        saleData.receiptNo = receiptNo;
        saleData.inventoryDeductions = inventoryUsage.map((usage, index) => {
          const inventorySnapshot = inventorySnapshots[index];
          const itemExists = inventorySnapshot.exists();
          const inventoryData = itemExists ? inventorySnapshot.data() : null;
          const deduction = calculateInventoryDeduction(
            usage.quantity,
            itemExists ? inventoryData.quantity : null
          );
          if (deduction.deductedQuantity > 0) {
            transaction.update(inventoryRefs[index], {
              quantity: inventoryData.quantity - deduction.deductedQuantity,
              updatedAt: serverTimestamp()
            });
          }
          return {
            inventoryItemId: usage.inventoryItemId,
            name: itemExists ? inventoryData.name : usage.name,
            unit: itemExists ? inventoryData.unit : usage.unit,
            requiredQuantity: usage.quantity,
            ...deduction
          };
        });
        transaction.set(counterRef, {
          lastNumber: number,
          lastReceiptNo: receiptNo,
          updatedAt: serverTimestamp()
        }, { merge: true });
        transaction.set(doc(db, "sales", saleId), saleData);
      });
    } catch (error) {
      elements.branchSelector.disabled = false;
      showToast(`Sale could not be saved to your owner account: ${firebaseErrorMessage(error)}`);
      renderCart();
      return;
    }
    elements.branchSelector.disabled = false;
    const sale = { ...saleData, id: saleId };
    sales = [...sales, sale];
    try {
      if (sale.staff) localStorage.setItem(staffStorageKey, sale.staff);
    } catch (error) {
      showToast(`Staff preference could not be saved: ${error.message}`);
    }
    resetDraft(false);
    const shortages = (sale.inventoryDeductions || []).filter((deduction) => deduction.shortfallQuantity > 0);
    const shortageMessage = shortages.length
      ? shortages.slice(0, 3).map((deduction) => deduction.missing
        ? `${deduction.name} is missing from inventory`
        : `${deduction.name} is short by ${deduction.shortfallQuantity} ${deduction.unit}`).join("; ")
        + (shortages.length > 3 ? `; and ${shortages.length - 3} more` : "")
      : "";
    showReceipt(sale, shortageMessage);
  }

  function receiptText(sale) {
    const lines = [
      "Derm Estetika",
      sale.branchName || "Unassigned / legacy",
      "",
      sale.receiptNo,
      `${sale.date} ${sale.time}`,
      `Customer: ${sale.customer}`
    ];
    if (sale.staff) lines.push(`Therapist: ${sale.staff}`);
    lines.push("");
    for (const item of sale.items) {
      lines.push(item.name);
      if (item.options) lines.push(`  ${item.options}`);
      lines.push(`${item.quantity} x ${formatMoney(item.unitPrice)}     ${formatMoney(item.lineTotal)}`);
    }
    lines.push("", `Subtotal: ${formatMoney(sale.subtotal)}`);
    if (sale.discount > 0) lines.push(`Discount: -${formatMoney(sale.discount)}`);
    lines.push(`TOTAL: ${formatMoney(sale.total)}`, `${sale.payment}: ${formatMoney(sale.tendered)}`);
    if (sale.change > 0) lines.push(`Change: ${formatMoney(sale.change)}`);
    if (sale.notes) lines.push(`Notes: ${sale.notes}`);
    lines.push("", "Thank you!");
    return lines.join("\n");
  }

  function showReceipt(sale, stockWarning = "") {
    $("#receipt-preview").textContent = receiptText(sale);
    $("#print-receipt").textContent = receiptText(sale);
    $("#receipt-dialog .sub").textContent = [
      `Receipt saved for ${sale.branchName || "Unassigned / legacy"}.`,
      stockWarning ? `Stock warning: ${stockWarning}.` : ""
    ].filter(Boolean).join(" ");
    elements.receiptDialog.showModal();
  }

  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function exportCsv(records, fileName) {
    const headers = [
      "Post Date", "Entry Type", "Category", "Payment Method", "Transaction Date",
      "Particulars", "Invoice", "Sales discount", "Sales return", "Withholding tax",
      "Amount", "Account type", "Owner account", "Branch"
    ];
    const rows = [headers];
    for (const sale of records) {
      const items = Array.isArray(sale.items) ? sale.items : [];
      const lineAmounts = items.map((item) => Math.max(0, Number(item.lineTotal) || 0));
      const grossSubtotal = lineAmounts.reduce((sum, amount) => sum + amount, 0);
      const saleDiscount = Math.min(Math.max(0, Number(sale.discount) || 0), grossSubtotal);
      const voided = sale.status === "void";
      const postDate = manilaDateString(sale.timestamp, sale.date);
      const lineDiscounts = allocateDiscount(lineAmounts, saleDiscount);
      items.forEach((item, index) => {
        const lineAmount = lineAmounts[index];
        const lineDiscount = lineDiscounts[index];
        let particulars = [
          `${item.quantity} x ${item.name}`,
          item.options
        ].filter(Boolean).join(" - ");
        if (voided && sale.voidReason) particulars += ` - Void reason: ${sale.voidReason}`;
        rows.push([
          postDate,
          voided ? "Void" : "Sale", item.category, sale.payment, sale.date,
          particulars, sale.receiptNo, voided ? 0 : lineDiscount,
          voided ? lineAmount : 0, 0, voided ? 0 : lineAmount, "",
          sale.ownerEmail || "Main owner", sale.branchName || "Unassigned / legacy"
        ]);
      });
    }
    const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("CSV exported.");
  }

  function manilaDateString(timestamp, fallback = "") {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return fallback;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function makeHistoryTable(records) {
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const labels = ["Receipt", "Customer", "Owner", "Time", "Total"];
    if (isPrimaryOwner(auth.currentUser)) labels.push("Action");
    for (const label of labels) {
      const th = document.createElement("th");
      th.textContent = label;
      if (label === "Total") th.className = "r";
      headerRow.append(th);
    }
    head.append(headerRow);
    const body = document.createElement("tbody");
    for (const sale of [...records].reverse()) {
      const row = document.createElement("tr");
      const values = [
        sale.receiptNo,
        sale.customer,
        sale.ownerEmail || "Main owner",
        sale.time?.slice(0, 5) || "",
        sale.status === "void" ? `VOID · ${formatMoney(sale.total)}` : formatMoney(sale.total)
      ];
      for (const value of values) {
        const cell = document.createElement("td");
        cell.textContent = String(value);
        if (value === formatMoney(sale.total) || value.startsWith("VOID · ")) cell.className = "r";
        row.append(cell);
      }
      if (isPrimaryOwner(auth.currentUser)) {
        const actionCell = document.createElement("td");
        if (sale.status !== "void") {
          const voidButton = document.createElement("button");
          voidButton.type = "button";
          voidButton.className = "btn catalog-delete";
          voidButton.textContent = "Void";
          voidButton.addEventListener("click", () => voidSale(sale));
          actionCell.append(voidButton);
        } else {
          actionCell.textContent = sale.voidReason || "Voided";
        }
        row.append(actionCell);
      }
      body.append(row);
    }
    table.append(head, body);
    return table;
  }

  function selectedHistoryPeriod() {
    const period = $("#history-period").value;
    const value = $("#history-date-filter").value;
    return { period, value };
  }

  async function resetAllSales() {
    if (!auth.currentUser || !isPrimaryOwner(auth.currentUser)) {
      showToast("Only the main owner can reset sales transactions.");
      return;
    }
    if ($("#reset-sales-confirmation").value.trim() !== "RESET") {
      showToast("Type RESET to confirm the full reset.");
      return;
    }

    try {
      const salesSnapshot = await getDocs(collection(db, "sales"));
      const saleDocuments = salesSnapshot.docs;
      for (let offset = 0; offset < saleDocuments.length; offset += 400) {
        const batch = writeBatch(db);
        saleDocuments.slice(offset, offset + 400).forEach((saleDocument) => {
          batch.delete(saleDocument.ref);
        });
        await batch.commit();
      }
    } catch (error) {
      showToast(`Sales transactions could not be reset: ${firebaseErrorMessage(error)}`);
      return;
    }

    sales = [];
    $("#reset-sales-confirmation").value = "";
    updateSalesHistory();
    showToast("All sales transactions have been reset.");
  }

  function historyDateRange(period, value) {
    if (period === "day" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const start = new Date(`${value}T00:00:00Z`);
      if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== value) return null;
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 1);
      return { start: value, end: end.toISOString().slice(0, 10) };
    }
    if (period === "month" && /^\d{4}-\d{2}$/.test(value)) {
      const [year, month] = value.split("-").map(Number);
      if (month < 1 || month > 12) return null;
      const nextYear = month === 12 ? year + 1 : year;
      const nextMonth = month === 12 ? 1 : month + 1;
      return {
        start: `${value}-01`,
        end: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`
      };
    }
    if (period === "year" && /^\d{1,4}$/.test(value)) {
      const year = Number(value);
      if (year < 1 || year > 9998) return null;
      return { start: `${String(year).padStart(4, "0")}-01-01`, end: `${String(year + 1).padStart(4, "0")}-01-01` };
    }
    return null;
  }

  async function loadAllSales() {
    const salesCollection = collection(db, "sales");
    const salesQuery = isPrimaryOwner(auth.currentUser)
      ? salesCollection
      : query(salesCollection, where("ownerUid", "==", auth.currentUser.uid));
    const snapshot = await getDocs(salesQuery);
    return snapshot.docs.map((saleDocument) => ({ ...saleDocument.data(), id: saleDocument.id }));
  }

  async function loadSalesForHistoryPeriod(period, value) {
    const range = historyDateRange(period, value);
    if (!range) return [];
    const filters = [
      where("date", ">=", range.start),
      where("date", "<", range.end)
    ];
    if (!isPrimaryOwner(auth.currentUser)) {
      filters.push(where("ownerUid", "==", auth.currentUser.uid));
    }
    const snapshot = await getDocs(query(collection(db, "sales"), ...filters));
    return snapshot.docs
      .map((saleDocument) => ({ ...saleDocument.data(), id: saleDocument.id }))
      .sort((left, right) => String(left.timestamp || "").localeCompare(String(right.timestamp || "")));
  }

  async function voidSale(sale) {
    if (!isPrimaryOwner(auth.currentUser) || !sale.id || sale.status === "void") return;
    const reason = window.prompt(`Why are you voiding receipt ${sale.receiptNo}?`);
    if (reason === null) return;
    if (!reason.trim()) {
      showToast("Enter a reason to void this sale.");
      return;
    }
    try {
      await updateDoc(doc(db, "sales", sale.id), {
        status: "void",
        voidReason: reason.trim(),
        voidedAt: serverTimestamp(),
        voidedBy: auth.currentUser.email || ""
      });
      showToast(`Receipt ${sale.receiptNo} voided.`);
      await updateSalesHistory();
    } catch (error) {
      showToast(`Sale could not be voided: ${firebaseErrorMessage(error)}`);
    }
  }

  async function updateSalesHistory() {
    const { period, value } = selectedHistoryPeriod();
    const requestId = ++historyLoadId;
    const body = $("#history-body");
    body.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "sub";
    loading.textContent = "Loading sales...";
    body.append(loading);
    let records;
    try {
      records = await loadSalesForHistoryPeriod(period, value);
    } catch (error) {
      if (requestId !== historyLoadId) return;
      body.replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Sales could not be loaded: ${firebaseErrorMessage(error)}`;
      body.append(message);
      return;
    }
    if (requestId !== historyLoadId) return;
    sales = records;
    const completedRecords = records.filter((sale) => sale.status !== "void");
    const revenue = completedRecords.reduce((sum, sale) => sum + Number(sale.total || 0), 0);
    const periodDate = period === "day" && value
      ? new Date(`${value}T12:00:00Z`)
      : period === "month" && value
        ? new Date(`${value}-01T12:00:00Z`)
        : null;
    $("#history-date").textContent = periodDate
      ? periodDate.toLocaleDateString(undefined, period === "day"
        ? { timeZone: "Asia/Manila", weekday: "long", year: "numeric", month: "long", day: "numeric" }
        : { timeZone: "Asia/Manila", year: "numeric", month: "long" })
      : value || "";
    body.replaceChildren();

    const summary = document.createElement("div");
    summary.className = "sumbox";
    for (const [label, value] of [["Completed sales", String(completedRecords.length)], ["Revenue", formatMoney(revenue)]]) {
      const tile = document.createElement("div");
      tile.append(document.createTextNode(label));
      const strong = document.createElement("b");
      strong.textContent = value;
      tile.append(strong);
      summary.append(tile);
    }
    body.append(summary);
    if (!records.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = value ? "No sales for this period." : "Select a period to view sales.";
      body.append(empty);
    } else {
      body.append(makeHistoryTable(records));
    }
  }

  function showTodaySales() {
    $("#history-period").value = "day";
    $("#history-date-filter").type = "date";
    $("#history-date-filter").value = localDateString();
    $("#reset-sales-button").hidden = !isPrimaryOwner(auth.currentUser);
    elements.historyDialog.showModal();
    updateSalesHistory();
  }

  function updateHistoryDateInput() {
    const period = $("#history-period").value;
    const input = $("#history-date-filter");
    const today = localDateString();
    if (period === "day") {
      input.type = "date";
      input.setAttribute("aria-label", "Select history date");
      input.value = today;
    } else if (period === "month") {
      input.type = "month";
      input.setAttribute("aria-label", "Select history month");
      input.value = today.slice(0, 7);
    } else {
      input.type = "number";
      input.setAttribute("aria-label", "Select history year");
      input.min = "1";
      input.max = "9998";
      input.step = "1";
      input.value = today.slice(0, 4);
    }
    updateSalesHistory();
  }

  function bindEvents() {
    elements.search.addEventListener("input", renderServices);
    elements.branchSelector.addEventListener("change", (event) => {
      switchBranch(event.target.value);
    });
    elements.discountValue.addEventListener("input", renderTotals);
    elements.discountMode.addEventListener("change", renderTotals);
    elements.cashReceived.addEventListener("input", renderTotals);
    populateCategorySelect();
    elements.saleDate.value = localDateString();
    try {
      elements.staff.value = localStorage.getItem(staffStorageKey) || "";
    } catch (error) {
      showToast(`Staff preference could not be loaded: ${error.message}`);
    }

    document.querySelectorAll("[data-payment]").forEach((button) => {
      button.addEventListener("click", () => {
        payment = button.dataset.payment;
        renderTotals();
      });
    });
    $("#add-service-button").addEventListener("click", confirmAddService);
    $("#cancel-service-button").addEventListener("click", () => elements.serviceDialog.close());
    $("#manage-services-button").addEventListener("click", () => {
      hideCatalogForm();
      $("#catalog-dialog").showModal();
    });
    $("#add-category-button")?.addEventListener("click", addCategory);
    $("#manage-owner-access-button").addEventListener("click", async () => {
      $("#catalog-dialog").close();
      $("#owner-access-dialog").showModal();
      await renderOwnerRequests();
    });
    $("#new-service-button").addEventListener("click", () => showCatalogForm(null));
    $("#add-catalog-inventory-usage").addEventListener("click", () => addCatalogInventoryUsageRow());
    $("#cancel-catalog-edit-button").addEventListener("click", hideCatalogForm);
    $("#catalog-service-form").addEventListener("submit", saveCatalogService);
    $("#lock-button").addEventListener("click", async () => {
      try {
        await signOut(auth);
        setAuthMessage("You have been signed out.");
      } catch (error) {
        showToast(`Could not lock the POS: ${firebaseErrorMessage(error)}`);
      }
    });
    $("#patients-button").addEventListener("click", () => {
      window.location.hash = "patients";
    });
    $("#inventory-button").addEventListener("click", () => {
      window.location.hash = "inventory";
    });
    $("#register-button").addEventListener("click", () => {
      window.location.hash = "";
    });
    window.addEventListener("hashchange", renderAppRoute);
    patientsFeature.bindEvents();
    inventoryFeature.bindEvents();
    historyFeature.bindEvents();
    $("#export-all-button").addEventListener("click", async () => {
      try {
        const records = await historyFeature.loadAllSales();
        exportCsv(records, `derm-estetika-sales-all-${localDateString()}.csv`);
      } catch (error) {
        showToast(`Sales could not be exported: ${firebaseErrorMessage(error)}`);
      }
    });
    $("#complete-sale-button").addEventListener("click", completeSale);
    $("#reset-sale-button").addEventListener("click", () => {
      if (!hasDraft()) {
        showToast("Current sale is already empty.");
        return;
      }
      $("#reset-sale-dialog").showModal();
    });
    $("#confirm-reset-sale-button").addEventListener("click", () => {
      $("#reset-sale-dialog").close();
      resetDraft();
    });
    $("#open-cart-button").addEventListener("click", () => elements.cartPanel.classList.add("open"));
    $("#close-cart-button").addEventListener("click", () => elements.cartPanel.classList.remove("open"));
    $("#print-receipt-button").addEventListener("click", () => {
      elements.receiptDialog.close();
      window.setTimeout(() => window.print(), 100);
    });
    document.querySelectorAll("[data-close-dialog]").forEach((button) => {
      button.addEventListener("click", () => {
        const dialog = document.getElementById(button.dataset.closeDialog);
        if (dialog?.open) dialog.close();
      });
    });
    for (const eventName of ["pointerdown", "keydown", "input", "change"]) {
      document.addEventListener(eventName, resetIdleLockTimer, { passive: true });
    }
  }

  const historyFeature = createHistoryFeature({
    db,
    auth,
    formatMoney,
    localDateString,
    isPrimaryOwner,
    getActiveBranchId: () => activeBranchId,
    getBranchName: (branchId) => branchForId(branchId).name,
    firebaseErrorMessage,
    showToast,
    exportSalesCsv: exportCsv
  });
  const inventoryFeature = createInventoryFeature({ db, auth, showToast, firebaseErrorMessage, localDateString });
  const patientsFeature = createPatientsFeature({
    db,
    auth,
    localDateString,
    isPrimaryOwner,
    firebaseErrorMessage,
    showToast,
    loadPatientSales: (patientId) => historyFeature.loadPatientSales(patientId),
    loadLinkedPatientSales: () => historyFeature.loadLinkedPatientSales()
  });

  function renderSidebarNavigation() {
    const activeId = window.location.hash === "#patients"
      ? "patients-button"
      : (window.location.hash === "#inventory" ? "inventory-button" : "register-button");
    document.querySelectorAll(".sidebar-link").forEach((button) => {
      const active = button.id === activeId;
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }

  function renderAppRoute() {
    const showPatients = window.location.hash === "#patients";
    const showInventory = window.location.hash === "#inventory";
    document.querySelector(".app").hidden = showPatients || showInventory;
    $("#open-cart-button").hidden = showPatients || showInventory;
    $("#patients-page").hidden = !showPatients;
    $("#inventory-page").hidden = !showInventory;
    renderSidebarNavigation();
    if (showPatients && auth.currentUser) patientsFeature.open();
    if (showInventory && auth.currentUser) inventoryFeature.open();
  }

  initializeAuth();
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => {
      console.error("Service worker registration failed.", error);
    });
  }
})();
