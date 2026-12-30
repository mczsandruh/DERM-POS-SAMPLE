import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where
} from "https://www.gstatic.com/firebasejs/12.7.0/firebase-firestore.js";

const $ = (selector) => document.querySelector(selector);

export function createInventoryFeature({ db, auth, showToast, firebaseErrorMessage }) {
  let inventoryItems = [];
  let editingInventoryId = null;

  async function loadInventoryItems() {
    if (!auth.currentUser) return;
    const snapshot = await getDocs(query(
      collection(db, "inventoryItems"),
      where("ownerUid", "==", auth.currentUser.uid)
    ));
    inventoryItems = snapshot.docs
      .map((item) => ({ ...item.data(), id: item.id }))
      .filter((item) => typeof item.name === "string" && Number.isSafeInteger(item.quantity))
      .sort((left, right) => left.name.localeCompare(right.name));
    renderInventoryList();
  }

  function showInventoryForm(item = null) {
    editingInventoryId = item?.id || null;
    $("#inventory-name").value = item?.name || "";
    $("#inventory-unit").value = item?.unit || "pcs";
    $("#inventory-quantity").value = item ? String(item.quantity) : "0";
    $("#inventory-low-stock").value = item ? String(item.lowStockAt) : "0";
    $("#inventory-form").hidden = false;
    $("#new-inventory-button").hidden = true;
    $("#inventory-list").hidden = true;
    $("#inventory-name").focus();
  }

  function hideInventoryForm() {
    editingInventoryId = null;
    $("#inventory-form").reset();
    $("#inventory-form").hidden = true;
    $("#new-inventory-button").hidden = false;
    $("#inventory-list").hidden = false;
  }

  function renderInventoryList() {
    const list = $("#inventory-list");
    if (!list) return;
    list.replaceChildren();
    if (!inventoryItems.length) {
      const empty = document.createElement("p");
      empty.className = "sub";
      empty.textContent = "No inventory items yet.";
      list.append(empty);
      return;
    }
    inventoryItems.forEach((item) => {
      const row = document.createElement("div");
      row.className = "catalog-service";
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = item.name;
      const meta = document.createElement("span");
      const isLow = item.quantity <= item.lowStockAt;
      meta.textContent = `${item.quantity} ${item.unit} · Low-stock warning at ${item.lowStockAt} ${item.unit}${isLow ? " · LOW STOCK" : ""}`;
      if (isLow) meta.className = "low-stock";
      details.append(name, meta);
      const actions = document.createElement("div");
      actions.className = "catalog-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn catalog-edit";
      edit.textContent = "Edit stock";
      edit.addEventListener("click", () => showInventoryForm(item));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn catalog-delete";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => deleteInventoryItem(item));
      actions.append(edit, remove);
      row.append(details, actions);
      list.append(row);
    });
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
        ownerUid: auth.currentUser.uid,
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

  async function showInventoryDialog() {
    hideInventoryForm();
    $("#inventory-dialog").showModal();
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
    $("#inventory-button").addEventListener("click", showInventoryDialog);
    $("#new-inventory-button").addEventListener("click", () => showInventoryForm());
    $("#cancel-inventory-edit-button").addEventListener("click", hideInventoryForm);
    $("#inventory-form").addEventListener("submit", saveInventoryItem);
  }

  return { bindEvents, clear, loadInventoryItems, showInventoryDialog };
}
