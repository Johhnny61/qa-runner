(function () {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const failMode = params.get("mode") === "fail";

  function byTestId(id) {
    return document.querySelector('[data-testid="' + id + '"]');
  }

  // Tabs: tasks / settings
  const tabTasks = byTestId("tab-tasks");
  const tabSettings = byTestId("tab-settings");
  const panelTasks = byTestId("tasks-panel");
  const panelSettings = byTestId("settings-panel");

  function selectTab(name) {
    const tasksSelected = name === "tasks";
    if (tabTasks && tabSettings && panelTasks && panelSettings) {
      tabTasks.setAttribute("aria-selected", tasksSelected ? "true" : "false");
      tabSettings.setAttribute("aria-selected", tasksSelected ? "false" : "true");
      panelTasks.hidden = !tasksSelected;
      panelSettings.hidden = tasksSelected;
    }
  }
  if (tabTasks) tabTasks.addEventListener("click", function () { selectTab("tasks"); });
  if (tabSettings) tabSettings.addEventListener("click", function () { selectTab("settings"); });

  // Smooth odometer animation (transform transition).
  const animateButton = byTestId("animate-button");
  const odometerValue = byTestId("odometer-value");
  let odometerAtRest = true;
  if (animateButton && odometerValue) {
    animateButton.addEventListener("click", function () {
      odometerAtRest = !odometerAtRest;
      odometerValue.style.transform = odometerAtRest ? "translateY(0px)" : "translateY(-10px)";
      odometerValue.textContent = odometerAtRest ? "1" : "999";
    });
  }

  // Intentionally teleporting animation: instant change without interpolation.
  const teleportButton = byTestId("teleport-button");
  const teleportNumber = byTestId("teleport-number");
  let teleportState = 0;
  if (teleportButton && teleportNumber) {
    teleportButton.addEventListener("click", function () {
      teleportState = teleportState === 0 ? 1 : 0;
      teleportNumber.textContent = teleportState === 0 ? "0" : "777";
      teleportNumber.style.transform = teleportState === 0 ? "translateY(0px)" : "translateY(12px)";
    });
  }

  // Modal + drawer
  const modal = byTestId("modal");
  const drawer = byTestId("drawer");
  const openModal = byTestId("open-modal");
  const openDrawer = byTestId("open-drawer");
  const closeModal = byTestId("close-modal");
  const closeDrawer = byTestId("close-drawer");

  function hideModal() { if (modal) modal.hidden = true; }
  function hideDrawer() { if (drawer) drawer.hidden = true; }

  if (openModal && modal) openModal.addEventListener("click", function () { modal.hidden = false; });
  if (openDrawer && drawer) openDrawer.addEventListener("click", function () { drawer.hidden = false; });
  if (closeModal) closeModal.addEventListener("click", hideModal);
  if (closeDrawer) closeDrawer.addEventListener("click", hideDrawer);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      hideModal();
      hideDrawer();
    }
  });

  // Data states rendered from GET /api/items (mocked per matrix dataState).
  const loadingIndicator = byTestId("loading-indicator");
  const errorState = byTestId("error-state");
  const emptyState = byTestId("empty-state");
  const dataPanel = byTestId("data-panel");
  const dataSummary = byTestId("data-summary");
  const itemList = document.getElementById("item-list");

  function setHidden(el, hidden) {
    if (el) el.hidden = hidden;
  }

  function renderItems(payload) {
    const items = payload && Array.isArray(payload.items) ? payload.items : [];
    setHidden(loadingIndicator, true);
    setHidden(errorState, true);
    setHidden(emptyState, items.length === 0);
    setHidden(dataPanel, items.length === 0);
    if (itemList) itemList.textContent = "";
    if (dataSummary) dataSummary.textContent = "Показано задач: " + items.length;
    if (items.length === 0 || !itemList) return;
    for (const item of items) {
      const li = document.createElement("li");
      const title = document.createElement("strong");
      title.className = "item-title";
      title.textContent = String(item.title ?? "");
      li.appendChild(title);
      if (item.amount !== undefined) {
        li.appendChild(document.createTextNode(" · сумма: " + String(item.amount)));
      }
      if (item.status) {
        li.appendChild(document.createTextNode(" · статус: " + String(item.status)));
      }
      itemList.appendChild(li);
    }
  }

  function renderError() {
    setHidden(loadingIndicator, true);
    setHidden(emptyState, true);
    setHidden(dataPanel, true);
    setHidden(errorState, false);
  }

  async function loadData() {
    try {
      const response = await fetch("/api/items", { headers: { accept: "application/json" } });
      if (!response.ok) {
        renderError();
        return;
      }
      const payload = await response.json();
      renderItems(payload);
    } catch (_error) {
      renderError();
    }
  }

  function activateFailMode() {
    const banner = byTestId("fail-banner");
    const wide = byTestId("fail-wide");
    setHidden(banner, false);
    setHidden(wide, false);
    fetch("/api/fail", { headers: { accept: "application/json" } }).catch(function () {});
    window.setTimeout(function () {
      throw new Error("Demo fail scenario: intentional JS error");
    }, 120);
  }

  if (failMode) activateFailMode();
  if (loadingIndicator) loadingIndicator.hidden = false;
  loadData();
})();
