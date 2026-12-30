import { calculateRestoredInventoryQuantity } from "./inventory-usage.mjs";
import {
  collection,
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);

export function createHistoryFeature({
  db,
  auth,
  formatMoney,
  localDateString,
  isPrimaryOwner,
  getActiveBranchId,
  getBranchName,
  firebaseErrorMessage,
  showToast,
  exportSalesCsv
}) {
  let historyLoadId = 0;

  function selectedHistoryPeriod() {
    return {
      period: $("#history-period").value,
      value: $("#history-date-filter").value
    };
  }

  function filterSalesByBranch(records) {
    const branchFilter = $("#history-branch-filter").value;
    if (branchFilter === "unassigned") return records.filter((sale) => !sale.branchId);
    if (branchFilter === "all") return records;
    return records.filter((sale) => sale.branchId === getActiveBranchId());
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
      return {
        start: `${String(year).padStart(4, "0")}-01-01`,
        end: `${String(year + 1).padStart(4, "0")}-01-01`
      };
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

  async function loadPatientSales(patientId) {
    const filters = [where("patientId", "==", patientId)];
    if (!isPrimaryOwner(auth.currentUser)) {
      filters.push(where("ownerUid", "==", auth.currentUser.uid));
    }
    const snapshot = await getDocs(query(collection(db, "sales"), ...filters));
    return snapshot.docs
      .map((saleDocument) => ({ ...saleDocument.data(), id: saleDocument.id }))
      .sort((left, right) => String(right.timestamp || "").localeCompare(String(left.timestamp || "")));
  }

  async function loadLinkedPatientSales() {
    const filters = [where("patientId", ">", "")];
    if (!isPrimaryOwner(auth.currentUser)) {
      filters.push(where("ownerUid", "==", auth.currentUser.uid));
    }
    const snapshot = await getDocs(query(collection(db, "sales"), ...filters));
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
    return filterSalesByBranch(snapshot.docs
      .map((saleDocument) => ({ ...saleDocument.data(), id: saleDocument.id }))
      .sort((left, right) => String(left.timestamp || "").localeCompare(String(right.timestamp || ""))));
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
      const restoredItems = await runTransaction(db, async (transaction) => {
        const saleRef = doc(db, "sales", sale.id);
        const saleSnapshot = await transaction.get(saleRef);
        if (!saleSnapshot.exists()) throw new Error("Cannot void this receipt because it no longer exists.");
        const currentSale = saleSnapshot.data();
        if (currentSale.status === "void") throw new Error("This receipt has already been voided.");
        const deductions = currentSale.inventoryDeductions || [];
        if (!Array.isArray(deductions)) throw new Error("Cannot restore stock because this receipt has invalid inventory data.");
        const restoreByItemId = new Map();
        deductions.forEach((deduction) => {
          if (!deduction || typeof deduction.inventoryItemId !== "string"
            || !Number.isSafeInteger(deduction.deductedQuantity) || deduction.deductedQuantity < 0) {
            throw new Error("Cannot restore stock because this receipt has invalid inventory data.");
          }
          if (!deduction.deductedQuantity) return;
          const restored = (restoreByItemId.get(deduction.inventoryItemId) || 0) + deduction.deductedQuantity;
          if (!Number.isSafeInteger(restored)) {
            throw new Error(`Cannot restore stock for ${deduction.name || "an inventory item"}; quantity is invalid.`);
          }
          restoreByItemId.set(deduction.inventoryItemId, restored);
        });
        const restoreItems = [...restoreByItemId.entries()];
        const inventoryRefs = restoreItems.map(([itemId]) => doc(db, "inventoryItems", itemId));
        const inventorySnapshots = await Promise.all(inventoryRefs.map((inventoryRef) => transaction.get(inventoryRef)));
        const nextQuantities = inventorySnapshots.map((inventorySnapshot, index) => {
          const [itemId, restoreQuantity] = restoreItems[index];
          if (!inventorySnapshot.exists()) {
            const deduction = deductions.find((entry) => entry.inventoryItemId === itemId);
            throw new Error(`Cannot void this receipt because ${deduction?.name || "an inventory item"} was deleted. Restore the original inventory record first.`);
          }
          const quantity = inventorySnapshot.data().quantity;
          let nextQuantity;
          try {
            nextQuantity = calculateRestoredInventoryQuantity(quantity, restoreQuantity);
          } catch {
            throw new Error(`Cannot restore stock for ${inventorySnapshot.data().name || "an inventory item"}; quantity is invalid.`);
          }
          return nextQuantity;
        });
        inventoryRefs.forEach((inventoryRef, index) => {
          transaction.update(inventoryRef, {
            quantity: nextQuantities[index],
            updatedAt: serverTimestamp()
          });
        });
        transaction.update(saleRef, {
          status: "void",
          voidReason: reason.trim(),
          voidedAt: serverTimestamp(),
          voidedBy: auth.currentUser.email || ""
        });
        return restoreItems.length;
      });
      showToast(restoredItems
        ? `Receipt ${sale.receiptNo} voided; deducted stock restored.`
        : `Receipt ${sale.receiptNo} voided.`);
      await updateSalesHistory();
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith("Cannot ")
        ? error.message
        : firebaseErrorMessage(error);
      showToast(`Sale could not be voided: ${message}`);
    }
  }

  function makeHistoryTable(records) {
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    const labels = ["Receipt", "Branch", "Customer", "Owner", "Time", "Total"];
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
        sale.branchName || "Unassigned / legacy",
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
    $("#reset-sales-confirmation").value = "";
    await updateSalesHistory();
    showToast("All sales transactions have been reset.");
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
    const completedRecords = records.filter((sale) => sale.status !== "void");
    const revenue = completedRecords.reduce((sum, sale) => sum + Number(sale.total || 0), 0);
    const periodDate = period === "day" && value
      ? new Date(`${value}T12:00:00Z`)
      : period === "month" && value
        ? new Date(`${value}-01T12:00:00Z`)
        : null;
    const dateLabel = periodDate
      ? periodDate.toLocaleDateString(undefined, period === "day"
        ? { timeZone: "Asia/Manila", weekday: "long", year: "numeric", month: "long", day: "numeric" }
        : { timeZone: "Asia/Manila", year: "numeric", month: "long" })
      : value || "";
    const branchFilter = $("#history-branch-filter").value;
    const branchLabel = branchFilter === "unassigned"
      ? "Unassigned / legacy"
      : branchFilter === "all"
        ? "All branches"
        : getBranchName(getActiveBranchId());
    $("#history-date").textContent = [dateLabel, branchLabel].filter(Boolean).join(" · ");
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
    $("#history-branch-filter").value = "active";
    $("#history-period").value = "day";
    $("#history-date-filter").type = "date";
    $("#history-date-filter").value = localDateString();
    $("#reset-sales-button").hidden = !isPrimaryOwner(auth.currentUser);
    $("#history-dialog").showModal();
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
    $("#today-button").addEventListener("click", showTodaySales);
    $("#history-period").addEventListener("change", updateHistoryDateInput);
    $("#history-date-filter").addEventListener("input", updateSalesHistory);
    $("#history-branch-filter").addEventListener("change", updateSalesHistory);
    $("#reset-sales-button").addEventListener("click", () => {
      if (!auth.currentUser || !isPrimaryOwner(auth.currentUser)) return;
      $("#reset-sales-confirmation").value = "";
      $("#confirm-reset-sales-button").disabled = true;
      $("#reset-sales-dialog").showModal();
    });
    $("#confirm-reset-sales-button").addEventListener("click", async () => {
      const button = $("#confirm-reset-sales-button");
      button.disabled = true;
      await resetAllSales();
      $("#reset-sales-dialog").close();
      button.disabled = false;
    });
    $("#reset-sales-confirmation").addEventListener("input", (event) => {
      $("#confirm-reset-sales-button").disabled = event.target.value.trim() !== "RESET";
    });
    $("#export-today-button").addEventListener("click", async () => {
      const { period, value } = selectedHistoryPeriod();
      if (!historyDateRange(period, value)) {
        showToast("Select a period before exporting.");
        return;
      }
      try {
        const records = await loadSalesForHistoryPeriod(period, value);
        const fileName = `derm-estetika-sales-${period}-${value}.csv`;
        exportSalesCsv(records, fileName);
      } catch (error) {
        showToast(`Sales could not be exported: ${firebaseErrorMessage(error)}`);
      }
    });
  }

  return {
    bindEvents,
    historyDateRange,
    loadAllSales,
    loadLinkedPatientSales,
    loadPatientSales,
    loadSalesForHistoryPeriod,
    resetAllSales,
    selectedHistoryPeriod,
    updateSalesHistory
  };
}
