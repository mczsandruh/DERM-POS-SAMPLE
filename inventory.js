import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);

export function createInventoryFeature({ db, auth, showToast, firebaseErrorMessage, localDateString }) {
  let inventoryItems = [];
  let editingInventoryId = null;

  async function loadInventoryItems() {
    if (!auth.currentUser) return;
    const snapshot = await getDocs(collection(db, "inventoryItems"));
    inventoryItems = snapshot.docs
      .map((item) => ({ ...item.data(), id: item.id }))
      .filter((item) => typeof item.name === "string" && Number.isSafeInteger(item.quantity))
      .sort((left, right) => left.name.localeCompare(right.name));
    renderInventoryList();
  }

  function showInventoryForm(item = null) {
    editingInventoryId = item?.id || null;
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
      if (existing) await updateDoc(itemRef, itemData);
      else await setDoc(itemRef, { ...itemData, createdAt: serverTimestamp() });
    } catch (error) {
      showToast(`Inventory item could not be saved: ${firebaseErrorMessage(error)}`);
      return;
    }
    const savedItem = { ...(existing || {}), id: itemRef.id, name, unit, quantity, lowStockAt };
    inventoryItems = [...inventoryItems.filter((item) => item.id !== savedItem.id), savedItem]
      .sort((left, right) => left.name.localeCompare(right.name));
    renderInventoryList();
    hideInventoryForm();
    showToast(existing ? "Inventory item updated." : "Inventory item created.");
  }

  async function deleteInventoryItem(item) {
    if (!window.confirm(`Delete "${item.name}" from inventory?`)) return;
    try {
      await deleteDoc(doc(db, "inventoryItems", item.id));
    } catch (error) {
      showToast(`Inventory item could not be deleted: ${firebaseErrorMessage(error)}`);
      return;
    }
    inventoryItems = inventoryItems.filter((candidate) => candidate.id !== item.id);
    renderInventoryList();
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

  function clear() {
    inventoryItems = [];
    renderInventoryList();
  }

  function bindEvents() {
    $("#new-inventory-button").addEventListener("click", () => showInventoryForm());
    $("#cancel-inventory-edit-button").addEventListener("click", hideInventoryForm);
    $("#inventory-form").addEventListener("submit", saveInventoryItem);
    $("#inventory-search").addEventListener("input", renderInventoryList);
    $("#inventory-status-filter").addEventListener("change", renderInventoryList);
    $("#inventory-export-button").addEventListener("click", exportInventory);
  }

  return { bindEvents, clear, loadInventoryItems, open };
}
