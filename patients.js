import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);

export function createPatientsFeature({
  db,
  auth,
  localDateString,
  isPrimaryOwner,
  firebaseErrorMessage,
  showToast,
  loadPatientSales,
  watchLinkedPatientSales
}) {
  let patientProfiles = [];
  let linkedSales = [];
  let salesByPatient = new Map();
  let branches = new Map();
  let selectedPatientId = null;
  let sortColumn = "name";
  let sortDirection = 1;
  let editingPatientId = null;
  let patientProfilesUnsubscribe = null;
  let linkedSalesUnsubscribe = null;
  let initialLoadPromise = null;
  let listenerGeneration = 0;

  function normalizePhone(phone) {
    let digits = String(phone || "").replace(/\D/g, "");
    if (digits.startsWith("63") && digits.length === 12) digits = `0${digits.slice(2)}`;
    return digits;
  }

  function branchIdForSale(sale) {
    return sale.branchId || "unassigned";
  }

  function branchLabelForSale(sale) {
    return sale.branchName || "Unassigned / legacy";
  }

  function saleDate(sale) {
    return sale.date || String(sale.timestamp || "").slice(0, 10);
  }

  function formatDate(value) {
    if (!value) return "No visits";
    const date = new Date(`${value}T12:00:00Z`);
    return Number.isFinite(date.getTime())
      ? date.toLocaleDateString(undefined, { timeZone: "Asia/Manila", year: "numeric", month: "short", day: "numeric" })
      : value;
  }

  function buildSalesSummary() {
    salesByPatient = new Map();
    branches = new Map();
    linkedSales.forEach((sale) => {
      if (typeof sale.patientId !== "string" || !sale.patientId) return;
      const branchId = branchIdForSale(sale);
      if (!branches.has(branchId)) branches.set(branchId, branchLabelForSale(sale));
      if (!salesByPatient.has(sale.patientId)) {
        salesByPatient.set(sale.patientId, {
          branches: new Set(),
          visits: 0,
          lastVisit: "",
          sales: []
        });
      }
      const summary = salesByPatient.get(sale.patientId);
      summary.branches.add(branchId);
      summary.sales.push(sale);
      if (sale.status === "void") return;
      summary.visits += 1;
      const date = saleDate(sale);
      if (date > summary.lastVisit) summary.lastVisit = date;
    });
    renderBranchFilter();
  }

  function renderPatientSelector() {
    const selector = $("#sale-patient");
    if (!selector) return;
    const selectedId = selector.value;
    selector.replaceChildren();
    const walkIn = document.createElement("option");
    walkIn.value = "";
    walkIn.textContent = "Walk-in / no linked profile";
    selector.append(walkIn);
    patientProfiles.filter((profile) => !profile.archived).forEach((profile) => {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = profile.phone ? `${profile.name} · ${profile.phone}` : profile.name;
      selector.append(option);
    });
    const selectedProfile = patientProfiles.find((profile) => profile.id === selectedId && !profile.archived);
    selector.value = selectedProfile ? selectedProfile.id : "";
    $("#sale-save-as-patient").disabled = Boolean(selectedProfile);
    if (selectedProfile) {
      $("#customer-name").value = selectedProfile.name;
      $("#customer-phone").value = selectedProfile.phone;
    } else if (selectedId) {
      showToast("The selected patient profile is archived or unavailable. Review the customer details.");
    }
    renderCheckoutPatientSuggestions();
  }

  function hideCheckoutPatientSuggestions() {
    const suggestions = $("#patient-checkout-suggestions");
    suggestions.hidden = true;
    suggestions.replaceChildren();
  }

  function selectCheckoutPatient(profile) {
    $("#sale-patient").value = profile.id;
    $("#customer-name").value = profile.name;
    $("#customer-phone").value = profile.phone;
    $("#sale-save-as-patient").checked = false;
    $("#sale-save-as-patient").disabled = true;
    hideCheckoutPatientSuggestions();
  }

  function renderCheckoutPatientSuggestions() {
    const suggestions = $("#patient-checkout-suggestions");
    if (!suggestions) return;
    const nameSearch = $("#customer-name").value.trim().toLocaleLowerCase();
    const phoneSearch = normalizePhone($("#customer-phone").value);
    if (!nameSearch && !phoneSearch) {
      hideCheckoutPatientSuggestions();
      return;
    }
    const matches = patientProfiles
      .filter((profile) => !profile.archived && (
        (nameSearch && profile.name.toLocaleLowerCase().includes(nameSearch))
        || (phoneSearch && (profile.normalizedPhone || normalizePhone(profile.phone)).includes(phoneSearch))
      ))
      .slice(0, 6);
    suggestions.replaceChildren();
    matches.forEach((profile) => {
      const option = document.createElement("button");
      option.type = "button";
      option.setAttribute("role", "option");
      option.textContent = profile.phone ? `${profile.name} · ${profile.phone}` : profile.name;
      option.addEventListener("click", () => selectCheckoutPatient(profile));
      suggestions.append(option);
    });
    suggestions.hidden = matches.length === 0;
  }

  function handleCheckoutPatientInput(event) {
    if ($("#sale-patient").value) $("#sale-patient").value = "";
    $("#sale-save-as-patient").disabled = false;
    if (event.currentTarget.id === "customer-phone") {
      const normalizedPhone = normalizePhone(event.currentTarget.value);
      if (normalizedPhone.length >= 7) {
        const exactMatches = patientProfiles.filter((profile) =>
          !profile.archived
          && (profile.normalizedPhone || normalizePhone(profile.phone)) === normalizedPhone
        );
        if (exactMatches.length === 1) {
          selectCheckoutPatient(exactMatches[0]);
          return;
        }
      }
    }
    renderCheckoutPatientSuggestions();
  }

  function createCheckoutPatientDraft() {
    const patientId = $("#sale-patient").value;
    if (!$("#sale-save-as-patient").checked || patientId) {
      return { patientId, profile: null };
    }
    const name = $("#customer-name").value.trim();
    const phone = $("#customer-phone").value.trim();
    if (!name || name.length > 120 || phone.length > 40) {
      return { error: "Enter a valid customer name and phone before saving a new patient profile." };
    }
    const normalizedPhone = normalizePhone(phone);
    if (normalizedPhone && patientProfiles.some((profile) =>
      !profile.archived
      && (profile.normalizedPhone || normalizePhone(profile.phone)) === normalizedPhone
    )) {
      return { error: "A patient profile already uses this phone. Select it from the suggestions instead." };
    }
    return {
      patientId: "",
      newPatient: { name, phone }
    };
  }

  function stopListening() {
    listenerGeneration += 1;
    if (patientProfilesUnsubscribe) patientProfilesUnsubscribe();
    if (linkedSalesUnsubscribe) linkedSalesUnsubscribe();
    patientProfilesUnsubscribe = null;
    linkedSalesUnsubscribe = null;
    initialLoadPromise = null;
  }

  function renderPatientData() {
    buildSalesSummary();
    renderPatientSelector();
    renderPatientList();
    renderPatientDetail();
  }

  function loadPatientProfiles() {
    if (!auth.currentUser) return Promise.resolve();
    if (patientProfilesUnsubscribe && linkedSalesUnsubscribe) {
      return initialLoadPromise || Promise.resolve();
    }
    const generation = ++listenerGeneration;
    let profilesReady = false;
    let salesReady = false;
    let settled = false;
    initialLoadPromise = new Promise((resolve, reject) => {
      const finish = () => {
        if (profilesReady && salesReady && !settled) {
          settled = true;
          resolve();
        }
      };
      const fail = (error) => {
        if (generation !== listenerGeneration) return;
        if (!settled) {
          settled = true;
          stopListening();
          reject(error);
          return;
        }
        stopListening();
        showToast(`Patient data updates stopped: ${firebaseErrorMessage(error)}`);
      };
      patientProfilesUnsubscribe = onSnapshot(collection(db, "patientProfiles"), (snapshot) => {
        if (generation !== listenerGeneration) return;
        const records = snapshot.docs.map((profile) => ({ ...profile.data(), id: profile.id }));
        const invalidCount = records.filter((profile) =>
          typeof profile.name !== "string" || typeof profile.phone !== "string"
        ).length;
        patientProfiles = records
          .filter((profile) => typeof profile.name === "string" && typeof profile.phone === "string")
          .map((profile) => ({
            ...profile,
            normalizedPhone: profile.normalizedPhone || normalizePhone(profile.phone),
            archived: profile.archived === true
          }))
          .sort((left, right) => left.name.localeCompare(right.name));
        renderPatientData();
        profilesReady = true;
        if (invalidCount) {
          showToast(`${invalidCount} invalid patient profile${invalidCount === 1 ? " was" : "s were"} skipped.`);
        }
        finish();
      }, fail);
      linkedSalesUnsubscribe = watchLinkedPatientSales((sales) => {
        if (generation !== listenerGeneration) return;
        linkedSales = sales;
        renderPatientData();
        salesReady = true;
        finish();
      }, fail);
    });
    return initialLoadPromise;
  }

  function renderBranchFilter() {
    const filter = $("#patient-branch-filter");
    if (!filter) return;
    const selected = filter.value;
    filter.replaceChildren();
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "All branches";
    filter.append(all);
    [...branches.entries()]
      .sort((left, right) => left[1].localeCompare(right[1]))
      .forEach(([id, label]) => {
        const option = document.createElement("option");
        option.value = id;
        option.textContent = label;
        filter.append(option);
      });
    filter.value = branches.has(selected) ? selected : "";
  }

  function patientSummary(profile) {
    return salesByPatient.get(profile.id) || {
      branches: new Set(),
      visits: 0,
      lastVisit: "",
      sales: []
    };
  }

  function getFilteredProfiles() {
    const search = $("#patient-search").value.trim().toLocaleLowerCase();
    const branchId = $("#patient-branch-filter").value;
    const recentFilter = $("#patient-recent-filter").value;
    const statusFilter = $("#patient-status-filter").value;
    const cutoff = new Date(`${localDateString()}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 90);
    const cutoffString = cutoff.toISOString().slice(0, 10);

    return patientProfiles.filter((profile) => {
      const summary = patientSummary(profile);
      const statusMatches = statusFilter === "all"
        || (statusFilter === "archived" ? profile.archived : !profile.archived);
      const branchMatches = !branchId || summary.branches.has(branchId);
      const recent = Boolean(summary.lastVisit && summary.lastVisit >= cutoffString);
      const recentMatches = recentFilter === "any"
        || (recentFilter === "recent" ? recent : !recent);
      const searchMatches = !search
        || `${profile.name} ${profile.phone}`.toLocaleLowerCase().includes(search);
      return statusMatches && branchMatches && recentMatches && searchMatches;
    });
  }

  function renderPatientOverview() {
    const activeProfiles = patientProfiles.filter((profile) => !profile.archived);
    const cutoff = new Date(`${localDateString()}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 90);
    const cutoffString = cutoff.toISOString().slice(0, 10);
    const recentProfiles = activeProfiles.filter((profile) => {
      const lastVisit = patientSummary(profile).lastVisit;
      return lastVisit && lastVisit >= cutoffString;
    }).length;
    const linkedVisits = activeProfiles.reduce(
      (total, profile) => total + patientSummary(profile).visits,
      0
    );
    $("#patient-metric-active").textContent = String(activeProfiles.length);
    $("#patient-metric-recent").textContent = String(recentProfiles);
    $("#patient-metric-visits").textContent = String(linkedVisits);
  }

  function compareProfiles(left, right) {
    const leftSummary = patientSummary(left);
    const rightSummary = patientSummary(right);
    let result;
    if (sortColumn === "phone") {
      result = left.phone.localeCompare(right.phone);
    } else if (sortColumn === "lastVisit") {
      result = leftSummary.lastVisit.localeCompare(rightSummary.lastVisit);
    } else if (sortColumn === "visits") {
      result = leftSummary.visits - rightSummary.visits;
    } else {
      result = left.name.localeCompare(right.name);
    }
    return result * sortDirection || left.name.localeCompare(right.name);
  }

  function renderPatientList() {
    const tableContainer = $("#patient-table-container");
    if (!tableContainer) return;
    renderPatientOverview();
    const profiles = getFilteredProfiles().sort(compareProfiles);
    $("#patient-result-count").textContent = `${profiles.length} ${profiles.length === 1 ? "patient" : "patients"}`;
    tableContainer.replaceChildren();
    if (!profiles.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = patientProfiles.length ? "No profiles match these filters." : "No patient profiles yet.";
      tableContainer.append(empty);
      return;
    }

    const table = document.createElement("table");
    table.className = "patient-table";
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    [
      ["name", "Name"],
      ["phone", "Phone"],
      ["lastVisit", "Last visit"],
      ["visits", "Visits"]
    ].forEach(([key, label]) => {
      const cell = document.createElement("th");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${label}${sortColumn === key ? (sortDirection > 0 ? " ↑" : " ↓") : ""}`;
      button.addEventListener("click", () => {
        if (sortColumn === key) sortDirection *= -1;
        else {
          sortColumn = key;
          sortDirection = key === "lastVisit" || key === "visits" ? -1 : 1;
        }
        renderPatientList();
      });
      cell.append(button);
      header.append(cell);
    });
    head.append(header);
    const body = document.createElement("tbody");
    profiles.forEach((profile) => {
      const summary = patientSummary(profile);
      const row = document.createElement("tr");
      if (profile.id === selectedPatientId) row.className = "selected";
      const nameCell = document.createElement("td");
      const select = document.createElement("button");
      select.type = "button";
      select.className = "patient-row-select";
      select.textContent = profile.name;
      select.addEventListener("click", () => selectPatient(profile.id));
      nameCell.append(select);
      const phoneCell = document.createElement("td");
      phoneCell.textContent = profile.phone || "—";
      const visitCell = document.createElement("td");
      visitCell.textContent = formatDate(summary.lastVisit);
      const visitsCell = document.createElement("td");
      visitsCell.textContent = String(summary.visits);
      row.append(nameCell, phoneCell, visitCell, visitsCell);
      body.append(row);
    });
    table.append(head, body);
    tableContainer.append(table);
  }

  function selectPatient(profileId) {
    selectedPatientId = profileId;
    $("#patients-page").classList.add("patient-detail-open");
    renderPatientList();
    renderPatientDetail();
  }

  function appendDetailField(container, label, value) {
    const field = document.createElement("div");
    field.className = "patient-detail-field";
    const heading = document.createElement("span");
    heading.textContent = label;
    const content = document.createElement("p");
    content.textContent = value || "—";
    field.append(heading, content);
    container.append(field);
  }

  function samePhoneProfiles(profile) {
    if (!profile.normalizedPhone) return [];
    return patientProfiles.filter((candidate) =>
      candidate.id !== profile.id
      && !candidate.archived
      && candidate.normalizedPhone === profile.normalizedPhone
    );
  }

  function renderPatientDetail() {
    const empty = $("#patient-detail-empty");
    const content = $("#patient-detail-content");
    const profile = patientProfiles.find((candidate) => candidate.id === selectedPatientId);
    if (!profile) {
      empty.hidden = false;
      content.hidden = true;
      return;
    }
    empty.hidden = true;
    content.hidden = false;
    $("#patient-detail-name").textContent = profile.name;
    $("#patient-detail-status").textContent = profile.archived ? "Archived" : "Active";
    $("#patient-detail-status").className = profile.archived ? "patient-status archived" : "patient-status";
    const summary = patientSummary(profile);
    $("#patient-detail-visits").textContent = String(summary.visits);
    $("#patient-detail-last-visit").textContent = formatDate(summary.lastVisit);
    $("#patient-detail-actions").replaceChildren();

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "btn catalog-edit";
    edit.textContent = "Edit";
    edit.addEventListener("click", () => showPatientForm(profile));
    const archive = document.createElement("button");
    archive.type = "button";
    archive.className = profile.archived ? "btn catalog-edit" : "btn catalog-delete";
    archive.textContent = profile.archived ? "Restore" : "Archive";
    archive.addEventListener("click", () => setArchived(profile, !profile.archived));
    $("#patient-detail-actions").append(edit, archive);
    const duplicates = samePhoneProfiles(profile);
    if (duplicates.length && isPrimaryOwner(auth.currentUser)) {
      const merge = document.createElement("button");
      merge.type = "button";
      merge.className = "btn catalog-edit";
      merge.textContent = `Merge ${duplicates.length} duplicate${duplicates.length === 1 ? "" : "s"}`;
      merge.addEventListener("click", () => mergeDuplicates(profile, duplicates));
      $("#patient-detail-actions").append(merge);
    }
    $("#patient-detail-contact").replaceChildren();
    appendDetailField($("#patient-detail-contact"), "Phone", profile.phone);
    appendDetailField($("#patient-detail-contact"), "Branch visits", [...summary.branches]
      .map((branchId) => branches.get(branchId) || "Unknown branch")
      .sort()
      .join(", "));
    const notes = $("#patient-detail-notes");
    notes.textContent = profile.notes || "No notes.";
    renderPatientSales(summary.sales);
  }

  function renderPatientSales(sales) {
    const list = $("#patient-detail-sales");
    list.replaceChildren();
    const heading = document.createElement("h3");
    heading.textContent = "Treatment history";
    list.append(heading);
    if (!sales.length) {
      const empty = document.createElement("p");
      empty.className = "sub";
      empty.textContent = "No treatments linked to this profile yet.";
      list.append(empty);
      return;
    }
    [...sales]
      .sort((left, right) => String(right.timestamp || "").localeCompare(String(left.timestamp || "")))
      .forEach((sale) => {
        const row = document.createElement("article");
        row.className = "patient-sale-row";
        const detail = document.createElement("div");
        const metadata = document.createElement("span");
        const items = (Array.isArray(sale.items) ? sale.items : [])
          .map((item) => `${item.name} × ${item.quantity}`)
          .join(", ");
        metadata.textContent = [
          formatDate(saleDate(sale)),
          branchLabelForSale(sale),
          items,
          sale.status === "void" ? "Voided" : ""
        ].filter(Boolean).join(" · ");
        detail.append(metadata);
        row.append(detail);
        list.append(row);
      });
  }

  function showPatientForm(profile = null) {
    editingPatientId = profile?.id || null;
    $("#patient-edit-form").reset();
    $("#patient-edit-name").value = profile?.name || "";
    $("#patient-edit-phone").value = profile?.phone || "";
    $("#patient-edit-notes").value = profile?.notes || "";
    $("#patient-duplicate-warning").hidden = true;
    $("#patient-edit-form").hidden = false;
    $("#patient-detail-content").hidden = true;
    $("#patient-detail-empty").hidden = true;
    $("#patient-edit-name").focus();
    $("#patients-page").classList.add("patient-detail-open");
    renderDuplicateWarning();
  }

  function cancelPatientForm() {
    editingPatientId = null;
    $("#patient-edit-form").reset();
    $("#patient-edit-form").hidden = true;
    renderPatientDetail();
  }

  function renderDuplicateWarning() {
    const phone = normalizePhone($("#patient-edit-phone").value);
    const editing = patientProfiles.find((profile) => profile.id === editingPatientId);
    const duplicates = phone
      ? patientProfiles.filter((profile) =>
        profile.id !== editingPatientId
        && !profile.archived
        && (profile.normalizedPhone || normalizePhone(profile.phone)) === phone
      )
      : [];
    const warning = $("#patient-duplicate-warning");
    warning.hidden = duplicates.length === 0;
    warning.textContent = duplicates.length
      ? `Possible duplicate: ${duplicates.map((profile) => `${profile.name} (${profile.phone})`).join(", ")}.`
      : "";
    if (editing && editing.archived && phone) warning.hidden = true;
  }

  async function savePatientProfile(event) {
    event.preventDefault();
    const name = $("#patient-edit-name").value.trim();
    const phone = $("#patient-edit-phone").value.trim();
    const notes = $("#patient-edit-notes").value.trim();
    const normalizedPhone = normalizePhone(phone);
    if (!name) {
      showToast("Enter the patient's name.");
      return;
    }
    const existing = patientProfiles.find((profile) => profile.id === editingPatientId);
    const duplicates = normalizedPhone
      ? patientProfiles.filter((profile) =>
        profile.id !== editingPatientId
        && !profile.archived
        && (profile.normalizedPhone || normalizePhone(profile.phone)) === normalizedPhone
      )
      : [];
    if (duplicates.length && !window.confirm(
      `A profile with this phone number already exists: ${duplicates.map((profile) => profile.name).join(", ")}. Save this profile anyway?`
    )) return;

    const profileRef = existing
      ? doc(db, "patientProfiles", existing.id)
      : doc(collection(db, "patientProfiles"));
    try {
      const profileData = {
        ownerUid: existing?.ownerUid || auth.currentUser.uid,
        name,
        phone,
        normalizedPhone,
        notes,
        archived: existing?.archived === true,
        createdBy: existing?.createdBy || existing?.ownerUid || auth.currentUser.uid,
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser.uid
      };
      if (existing) await updateDoc(profileRef, profileData);
      else await setDoc(profileRef, {
        ...profileData,
        createdAt: serverTimestamp(),
        createdBy: auth.currentUser.uid
      });
    } catch (error) {
      showToast(`Patient profile could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    const savedProfile = {
      ...(existing || {}),
      id: profileRef.id,
      ownerUid: existing?.ownerUid || auth.currentUser.uid,
      name,
      phone,
      normalizedPhone,
      notes,
      archived: existing?.archived === true
    };
    patientProfiles = [...patientProfiles.filter((profile) => profile.id !== savedProfile.id), savedProfile]
      .sort((left, right) => left.name.localeCompare(right.name));
    selectedPatientId = savedProfile.id;
    renderPatientSelector();
    if ($("#sale-patient").value === savedProfile.id) {
      $("#customer-name").value = name;
      $("#customer-phone").value = phone;
    }
    $("#patient-edit-form").hidden = true;
    editingPatientId = null;
    renderBranchFilter();
    renderPatientList();
    renderPatientDetail();
    showToast(existing ? "Patient profile updated." : "Patient profile created.");
  }

  async function setArchived(profile, archived) {
    const action = archived ? "Archive" : "Restore";
    if (!window.confirm(`${action} ${profile.name}'s patient profile?`)) return;
    try {
      await updateDoc(doc(db, "patientProfiles", profile.id), {
        archived,
        createdBy: profile.createdBy || profile.ownerUid || auth.currentUser.uid,
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser.uid
      });
    } catch (error) {
      showToast(`Patient profile could not be ${archived ? "archived" : "restored"}: ${firebaseErrorMessage(error)}`);
      return;
    }
    patientProfiles = patientProfiles.map((candidate) =>
      candidate.id === profile.id ? { ...candidate, archived } : candidate
    );
    renderPatientSelector();
    renderPatientList();
    renderPatientDetail();
    showToast(archived ? "Patient profile archived." : "Patient profile restored.");
  }

  async function mergeDuplicates(profile, duplicates) {
    if (!isPrimaryOwner(auth.currentUser)) {
      showToast("Only the main owner can merge profiles across branches.");
      return;
    }
    const confirmed = window.confirm(
      `Merge ${duplicates.length} duplicate profile${duplicates.length === 1 ? "" : "s"} into ${profile.name}? Treatment history will move to this profile, and the duplicates will be archived.`
    );
    if (!confirmed) return;
    let movedSales = 0;
    let archivedProfiles = 0;
    try {
      for (const duplicate of duplicates) {
        const records = await loadPatientSales(duplicate.id);
        for (let offset = 0; offset < records.length; offset += 400) {
          const batch = writeBatch(db);
          records.slice(offset, offset + 400).forEach((sale) => {
            batch.update(doc(db, "sales", sale.id), { patientId: profile.id });
          });
          await batch.commit();
          movedSales += records.slice(offset, offset + 400).length;
        }
        await updateDoc(doc(db, "patientProfiles", duplicate.id), {
          archived: true,
          createdBy: duplicate.createdBy || duplicate.ownerUid || auth.currentUser.uid,
          updatedAt: serverTimestamp(),
          updatedBy: auth.currentUser.uid
        });
        archivedProfiles += 1;
      }
      await loadPatientProfiles();
      selectedPatientId = profile.id;
      renderPatientDetail();
      showToast(`Merged ${archivedProfiles} profile${archivedProfiles === 1 ? "" : "s"} and moved ${movedSales} sale${movedSales === 1 ? "" : "s"}.`);
    } catch (error) {
      await loadPatientProfiles();
      selectedPatientId = profile.id;
      renderPatientDetail();
      showToast(`Merge stopped after moving ${movedSales} sales and archiving ${archivedProfiles} profiles: ${firebaseErrorMessage(error)}`);
    }
  }

  function exportPatients() {
    const rows = [[
      "Patient name",
      "Phone",
      "Last visit",
      "Visits",
      "Branches",
      "Status"
    ]];
    getFilteredProfiles().sort(compareProfiles).forEach((profile) => {
      const summary = patientSummary(profile);
      const values = [
        profile.name,
        profile.phone,
        summary.lastVisit,
        summary.visits,
        [...summary.branches].map((id) => branches.get(id) || "Unknown branch").join("; "),
        profile.archived ? "Archived" : "Active"
      ].map((value) => csvCell(value));
      rows.push(values);
    });
    const contents = `\uFEFF${rows.map((row) => row.join(",")).join("\r\n")}\r\n`;
    const url = URL.createObjectURL(new Blob([contents], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `derm-estetika-patients-${localDateString()}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Patient list exported.");
  }

  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function bindEvents() {
    $("#patient-search").addEventListener("input", renderPatientList);
    $("#patient-branch-filter").addEventListener("change", renderPatientList);
    $("#patient-recent-filter").addEventListener("change", renderPatientList);
    $("#patient-status-filter").addEventListener("change", renderPatientList);
    $("#patients-new-button").addEventListener("click", () => showPatientForm());
    $("#patient-edit-form").addEventListener("submit", savePatientProfile);
    $("#patient-edit-phone").addEventListener("input", renderDuplicateWarning);
    $("#patient-cancel-edit").addEventListener("click", cancelPatientForm);
    $("#patient-export-button").addEventListener("click", exportPatients);
    $("#patient-back-button").addEventListener("click", () => {
      $("#patients-page").classList.remove("patient-detail-open");
    });
    $("#patient-register-button").addEventListener("click", () => {
      window.location.hash = "";
    });
    $("#sale-patient").addEventListener("change", () => {
      const profile = patientProfiles.find((candidate) =>
        candidate.id === $("#sale-patient").value && !candidate.archived
      );
      if (!profile) return;
      selectCheckoutPatient(profile);
    });
    for (const input of [$("#customer-name"), $("#customer-phone")]) {
      input.addEventListener("input", handleCheckoutPatientInput);
    }
  }

  async function open() {
    $("#patients-page").classList.remove("patient-detail-open");
    try {
      await loadPatientProfiles();
    } catch (error) {
      $("#patient-table-container").replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Patient records could not be loaded: ${firebaseErrorMessage(error)}`;
      $("#patient-table-container").append(message);
      $("#patient-detail-empty").textContent = "Patient details are unavailable until the shared records load.";
    }
  }

  function clear() {
    stopListening();
    patientProfiles = [];
    linkedSales = [];
    salesByPatient = new Map();
    branches = new Map();
    selectedPatientId = null;
    renderPatientSelector();
    renderBranchFilter();
    renderPatientList();
    renderPatientDetail();
    $("#patients-page").classList.remove("patient-detail-open");
  }

  return {
    bindEvents,
    clear,
    createCheckoutPatientDraft,
    getSelectedPatientId: () => $("#sale-patient").value,
    loadPatientProfiles,
    open
  };
}
