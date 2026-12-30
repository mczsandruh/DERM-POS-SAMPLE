"use strict";

(() => {
  const button = document.querySelector("#export-local-backup");
  if (!button || window.location.protocol !== "file:") return;

  button.hidden = false;
  const clearButton = document.querySelector("#clear-local-sales");
  clearButton.hidden = false;
  button.addEventListener("click", () => {
    const message = document.querySelector("#auth-message");
    try {
      const savedSales = localStorage.getItem("dermEstetikaSalesV1");
      const savedCatalog = localStorage.getItem("dermEstetikaCatalogV1");
      const backup = {
        version: 1,
        sales: savedSales ? JSON.parse(savedSales) : [],
        catalog: savedCatalog ? JSON.parse(savedCatalog) : null
      };
      const blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `derm-estetika-local-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      message.textContent = `Backup downloaded with ${backup.sales.length} saved sales. Keep this file private.`;
    } catch (error) {
      message.textContent = `Backup could not be created: ${error.message}`;
    }
  });
  clearButton.addEventListener("click", () => {
    if (!window.confirm("Only continue after confirming the sales are present in Firestore. This permanently clears local sales and services from this browser.")) return;
    try {
      localStorage.removeItem("dermEstetikaSalesV1");
      localStorage.removeItem("dermEstetikaCatalogV1");
      document.querySelector("#auth-message").textContent = "Local sales and services cleared. Close any other old POS tabs to remove their in-memory data.";
    } catch (error) {
      document.querySelector("#auth-message").textContent = `Local data could not be cleared: ${error.message}`;
    }
  });
})();
