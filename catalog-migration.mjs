function categoryKey(value) {
  return typeof value === "string" ? value.trim() : "";
}

function serviceKeys(service) {
  if (!service || typeof service !== "object") return [];
  const keys = [];
  if (typeof service.id === "string" && service.id) keys.push(`id:${service.id}`);
  if (typeof service.name === "string" && service.name.trim()
    && typeof service.category === "string" && service.category.trim()) {
    keys.push(`name:${categoryKey(service.category)}\u0000${service.name.trim().toLocaleLowerCase()}`);
  }
  return keys;
}

export function mergeCatalogAdditively(currentCatalog, bundledCatalog) {
  const categories = Array.isArray(currentCatalog?.categories)
    ? [...currentCatalog.categories]
    : [];
  const knownCategories = new Set(categories.map(categoryKey).filter(Boolean));
  (Array.isArray(bundledCatalog?.categories) ? bundledCatalog.categories : []).forEach((category) => {
    const key = categoryKey(category);
    if (key && !knownCategories.has(key)) {
      categories.push(category);
      knownCategories.add(key);
    }
  });

  const services = Array.isArray(currentCatalog?.services)
    ? [...currentCatalog.services]
    : [];
  const knownServiceKeys = new Set(services.flatMap(serviceKeys));
  let addedServices = 0;
  (Array.isArray(bundledCatalog?.services) ? bundledCatalog.services : []).forEach((service) => {
    const keys = serviceKeys(service);
    if (!keys.length || keys.some((key) => knownServiceKeys.has(key))) return;
    services.push(service);
    keys.forEach((key) => knownServiceKeys.add(key));
    addedServices += 1;
  });

  return { categories, services, addedServices };
}
