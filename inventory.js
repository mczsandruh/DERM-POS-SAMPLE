import { createInventoryLogRecord } from "./inventory-log.mjs";
import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);

export function createInventoryFeature({
  db,
  auth,
  showToast,
  firebaseErrorMessage,
  localDateString,
  onInventoryChanged = () => {},
  getActiveBranchId,
  getBranchName
}) {
  let inventoryItems = [];
  let editingInventoryId = null;
  let editingInventoryOriginalQuantity = null;
  let inventoryUnsubscribe = null;
  let inventoryLoadPromise = null;
  let inventoryListenerGeneration = 0;

  function loadInventoryItems() {
    if (!auth.currentUser) return Promise.resolve();
    if (inventoryUnsubscribe) return inventoryLoadPromise || Promise.resolve();
    const generation = ++inventoryListenerGeneration;
    inventoryLoadPromise = new Promise((resolve, reject) => {
      let firstSnapshot = true;
      const handleError = (error) => {
        if (generation !== inventoryListenerGeneration) return;
        if (firstSnapshot) {
          stopInventoryListener();
          reject(error);
          return;
        }
        stopInventoryListener();
        showToast(`Inventory updates stopped: ${firebaseErrorMessage(error)}`);
      };
      inventoryUnsubscribe = onSnapshot(collection(db, "inventoryItems"), (snapshot) => {
        if (generation !== inventoryListenerGeneration) return;
        inventoryItems = snapshot.docs
          .map((item) => ({ ...item.data(), id: item.id }))
          .filter((item) => typeof item.name === "string" && Number.isSafeInteger(item.quantity))
          .sort((left, right) => left.name.localeCompare(right.name));
        renderInventoryList();
        onInventoryChanged(inventoryItems);
        if (firstSnapshot) {
          firstSnapshot = false;
          resolve();
        }
      }, handleError);
    });
    return inventoryLoadPromise;
  }

  function stopInventoryListener() {
    inventoryListenerGeneration += 1;
    if (inventoryUnsubscribe) inventoryUnsubscribe();
    inventoryUnsubscribe = null;
    inventoryLoadPromise = null;
  }

  function showInventoryForm(item = null) {
    editingInventoryId = item?.id || null;
    editingInventoryOriginalQuantity = item ? item.quantity : null;
    $("#inventory-form-title").textContent = item ? "Edit inventory item" : "Add inventory item";
    $("#inventory-name").value = item?.name || "";
    $("#inventory-unit").value = item?.unit || "pcs";
    $("#inventory-quantity").value = item ? String(item.quantity) : "0";
    $("#inventory-low-stock").value = item ? String(item.lowStockAt) : "0";
    $("#inventory-form").hidden = false;
    $("#new-inventory-button").hidden = true;
    $("#inventory-toolbar").hidden = true;
    $("#inventory-list").hidden = true;
    $("#inventory-name").focus();
  }

  function hideInventoryForm() {
    editingInventoryId = null;
    editingInventoryOriginalQuantity = null;
    $("#inventory-form").reset();
    $("#inventory-form").hidden = true;
    $("#new-inventory-button").hidden = false;
    $("#inventory-toolbar").hidden = false;
    $("#inventory-list").hidden = false;
  }

  function renderInventoryList() {
    const list = $("#inventory-list");
    if (!list) return;
    list.replaceChildren();
    const search = $("#inventory-search").value.trim().toLocaleLowerCase();
    const status = $("#inventory-status-filter").value;
    const filteredItems = inventoryItems.filter((item) => {
      const matchesSearch = item.name.toLocaleLowerCase().includes(search);
      const isLow = item.quantity <= item.lowStockAt;
      const matchesStatus = status === "all"
        || (status === "low" && isLow)
        || (status === "in-stock" && !isLow);
      return matchesSearch && matchesStatus;
    });
    $("#inventory-result-count").textContent = `Showing ${filteredItems.length} of ${inventoryItems.length} ${inventoryItems.length === 1 ? "item" : "items"}`;
    if (!filteredItems.length) {
      const empty = document.createElement("p");
      empty.className = "inventory-empty";
      empty.textContent = inventoryItems.length
        ? "No inventory items match these filters."
        : "No inventory items yet. Add an item to start tracking stock.";
      list.append(empty);
      return;
    }
    const table = document.createElement("table");
    table.className = "inventory-table";
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    ["Item name", "In stock", "Restock at", "Status", "Actions"].forEach((label) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      header.append(cell);
    });
    head.append(header);
    const body = document.createElement("tbody");
    filteredItems.forEach((item) => {
      const isLow = item.quantity <= item.lowStockAt;
      const row = document.createElement("tr");
      const name = document.createElement("th");
      name.scope = "row";
      name.className = "inventory-item-name";
      name.textContent = item.name;
      const quantity = document.createElement("td");
      quantity.textContent = `${item.quantity} ${item.unit}`;
      const lowStockAt = document.createElement("td");
      lowStockAt.textContent = `${item.lowStockAt} ${item.unit}`;
      const statusCell = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = isLow ? "inventory-status-badge low" : "inventory-status-badge";
      badge.textContent = isLow ? "Low stock" : "In stock";
      statusCell.append(badge);
      const actionCell = document.createElement("td");
      actionCell.className = "inventory-actions-cell";
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn catalog-edit";
      edit.textContent = "Edit";
      edit.setAttribute("aria-label", `Edit stock for ${item.name}`);
      edit.addEventListener("click", () => showInventoryForm(item));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn catalog-delete";
      remove.textContent = "Delete";
      remove.setAttribute("aria-label", `Delete ${item.name}`);
      remove.addEventListener("click", () => deleteInventoryItem(item));
      actions.append(edit, remove);
      actionCell.append(actions);
      row.append(name, quantity, lowStockAt, statusCell, actionCell);
      body.append(row);
    });
    table.append(head, body);
    list.append(table);
  }

  async function saveInventoryItem(event) {
    event.preventDefault();
    const name = $("#inventory-name").value.trim();
    const unit = $("#inventory-unit").value.trim();
    const quantity = Number($("#inventory-quantity").value);
    const lowStockAt = Number($("#inventory-low-stock").value);
    if (!name || !unit || !Number.isSafeInteger(quantity) || quantity < 0
      || !Number.isSafeInteger(lowStockAt) || lowStockAt < 0) {
      showToast("Enter a name, unit, and valid whole-number stock quantities.");
      return;
    }
    const existing = inventoryItems.find((item) => item.id === editingInventoryId);
    if (editingInventoryId && !existing) {
      showToast("This inventory item changed or was removed elsewhere. Refresh the list before editing it.");
      return;
    }
    const itemRef = existing
      ? doc(db, "inventoryItems", existing.id)
      : doc(collection(db, "inventoryItems"));
    try {
      const itemData = {
        ownerUid: existing?.ownerUid || auth.currentUser.uid,
        name,
        unit,
        quantity,
        lowStockAt,
        updatedAt: serverTimestamp()
      };
      if (existing) {
        let stockConflict = false;
        const logRef = quantity !== existing.quantity
          ? doc(collection(db, "inventoryLogs"))
          : null;
        await runTransaction(db, async (transaction) => {
          const currentSnapshot = await transaction.get(itemRef);
          if (!currentSnapshot.exists()) {
            stockConflict = true;
            return;
          }
          if (currentSnapshot.data().quantity !== editingInventoryOriginalQuantity) {
            stockConflict = true;
            return;
          }
          transaction.update(itemRef, itemData);
          if (logRef && currentSnapshot.data().quantity !== quantity) {
            transaction.set(logRef, createInventoryLogRecord({
              ownerUid: auth.currentUser.uid,
              actorUid: auth.currentUser.uid,
              actorEmail: auth.currentUser.email || "",
              inventoryItemId: itemRef.id,
              name,
              unit,
              beforeQuantity: currentSnapshot.data().quantity,
              afterQuantity: quantity,
              reason: "manual_adjustment",
              branchId: getActiveBranchId(),
              branchName: getBranchName(getActiveBranchId()),
              timestamp: serverTimestamp()
            }));
          }
        });
        if (stockConflict) {
          showToast("Stock changed elsewhere while this form was open. Review the latest quantity and try again.");
          return;
        }
      } else {
        const logRef = quantity > 0 ? doc(collection(db, "inventoryLogs")) : null;
        await runTransaction(db, async (transaction) => {
          transaction.set(itemRef, { ...itemData, createdAt: serverTimestamp() });
          if (logRef) {
            transaction.set(logRef, createInventoryLogRecord({
              ownerUid: auth.currentUser.uid,
              actorUid: auth.currentUser.uid,
              actorEmail: auth.currentUser.email || "",
              inventoryItemId: itemRef.id,
              name,
              unit,
              beforeQuantity: 0,
              afterQuantity: quantity,
              reason: "initial_stock",
              branchId: getActiveBranchId(),
              branchName: getBranchName(getActiveBranchId()),
              timestamp: serverTimestamp()
            }));
          }
        });
      }
    } catch (error) {
      showToast(`Inventory item could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    const savedItem = { ...(existing || {}), id: itemRef.id, name, unit, quantity, lowStockAt };
    inventoryItems = [...inventoryItems.filter((item) => item.id !== savedItem.id), savedItem]
      .sort((left, right) => left.name.localeCompare(right.name));
    renderInventoryList();
    onInventoryChanged(inventoryItems);
    hideInventoryForm();
    showToast(existing ? "Inventory item updated." : "Inventory item created.");
  }

  async function deleteInventoryItem(item) {
    if (!window.confirm(`Delete "${item.name}" from inventory?`)) return;
    let itemMissing = false;
    try {
      const itemRef = doc(db, "inventoryItems", item.id);
      const logRef = doc(collection(db, "inventoryLogs"));
      await runTransaction(db, async (transaction) => {
        const itemSnapshot = await transaction.get(itemRef);
        if (!itemSnapshot.exists()) {
          itemMissing = true;
          return;
        }
        const currentItem = itemSnapshot.data();
        transaction.delete(itemRef);
        transaction.set(logRef, createInventoryLogRecord({
          ownerUid: auth.currentUser.uid,
          actorUid: auth.currentUser.uid,
          actorEmail: auth.currentUser.email || "",
          inventoryItemId: itemRef.id,
          name: currentItem.name,
          unit: currentItem.unit,
          beforeQuantity: currentItem.quantity,
          afterQuantity: 0,
          reason: "inventory_deleted",
          branchId: getActiveBranchId(),
          branchName: getBranchName(getActiveBranchId()),
          timestamp: serverTimestamp()
        }));
      });
    } catch (error) {
      showToast(`Inventory item could not be deleted: ${firebaseErrorMessage(error)}`);
      return;
    }
    if (itemMissing) {
      showToast("This inventory item was already removed elsewhere. Refresh the list.");
      return;
    }
    inventoryItems = inventoryItems.filter((candidate) => candidate.id !== item.id);
    renderInventoryList();
    onInventoryChanged(inventoryItems);
    showToast("Inventory item deleted.");
  }

  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function exportInventory() {
    const rows = [[
      "Item name",
      "Unit",
      "Quantity in stock",
      "Low-stock threshold",
      "Status"
    ]];
    inventoryItems.forEach((item) => {
      rows.push([
        item.name,
        item.unit,
        item.quantity,
        item.lowStockAt,
        item.quantity <= item.lowStockAt ? "Low stock" : "In stock"
      ].map(csvCell));
    });
    const contents = `\uFEFF${rows.map((row) => row.join(",")).join("\r\n")}\r\n`;
    const url = URL.createObjectURL(new Blob([contents], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `derm-estetika-inventory-${localDateString()}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Inventory exported.");
  }

  async function open() {
    hideInventoryForm();
    $("#inventory-search").value = "";
    $("#inventory-status-filter").value = "all";
    try {
      await loadInventoryItems();
    } catch (error) {
      $("#inventory-list").replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Inventory could not be loaded: ${firebaseErrorMessage(error)}`;
      $("#inventory-list").append(message);
    }
  }

  function formatAuditTime(timestamp) {
    if (!timestamp || typeof timestamp.toDate !== "function") return "Unknown time";
    return timestamp.toDate().toLocaleString();
  }

  function renderInventoryAudit(records) {
    const list = $("#inventory-audit-list");
    list.replaceChildren();
    if (!records.length) {
      const empty = document.createElement("p");
      empty.className = "inventory-empty";
      empty.textContent = "No stock activity has been recorded yet.";
      list.append(empty);
      return;
    }
    const reasonLabels = {
      sale: "Sale deduction",
      void: "Void restoration",
      manual_adjustment: "Manual adjustment",
      initial_stock: "Initial stock",
      inventory_deleted: "Item removed"
    };
    const table = document.createElement("table");
    table.className = "inventory-table";
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    ["When", "Item", "Change", "Reason", "Branch", "Receipt", "By"].forEach((label) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      header.append(cell);
    });
    head.append(header);
    const body = document.createElement("tbody");
    records.forEach((record) => {
      const row = document.createElement("tr");
      const values = [
        formatAuditTime(record.timestamp),
        record.name || "Unknown item",
        record.changeQuantity > 0
          ? `+${record.changeQuantity} ${record.unit || ""}`.trim()
          : record.changeQuantity < 0
            ? `${record.changeQuantity} ${record.unit || ""}`.trim()
            : "Removed",
        reasonLabels[record.reason] || record.reason || "Unknown",
        record.branchName || "Unassigned / legacy",
        record.receiptNo || "—",
        record.actorEmail || "Unknown"
      ];
      values.forEach((value) => {
        const cell = document.createElement("td");
        cell.textContent = String(value);
        row.append(cell);
      });
      body.append(row);
    });
    table.append(head, body);
    list.append(table);
  }

  async function showInventoryAudit() {
    const dialog = $("#inventory-audit-dialog");
    const list = $("#inventory-audit-list");
    dialog.showModal();
    list.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "sub";
    loading.textContent = "Loading stock activity...";
    list.append(loading);
    try {
      const snapshot = await getDocs(query(
        collection(db, "inventoryLogs"),
        orderBy("timestamp", "desc"),
        limit(100)
      ));
      renderInventoryAudit(snapshot.docs.map((entry) => entry.data()));
    } catch (error) {
      list.replaceChildren();
      const message = document.createElement("p");
      message.className = "sub";
      message.textContent = `Stock activity could not be loaded: ${firebaseErrorMessage(error)}`;
      list.append(message);
    }
  }

  function clear() {
    stopInventoryListener();
    inventoryItems = [];
    renderInventoryList();
    onInventoryChanged(inventoryItems, false);
  }

  function bindEvents() {
    $("#new-inventory-button").addEventListener("click", () => showInventoryForm());
    $("#cancel-inventory-edit-button").addEventListener("click", hideInventoryForm);
    $("#inventory-form").addEventListener("submit", saveInventoryItem);
    $("#inventory-search").addEventListener("input", renderInventoryList);
    $("#inventory-status-filter").addEventListener("change", renderInventoryList);
    $("#inventory-export-button").addEventListener("click", exportInventory);
    $("#inventory-audit-button").addEventListener("click", showInventoryAudit);
  }

  return { bindEvents, clear, loadInventoryItems, open };
}
