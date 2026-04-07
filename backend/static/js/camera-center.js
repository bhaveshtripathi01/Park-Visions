(function () {
  const root = document.getElementById("camera-center-page");
  if (!root) return;

  const state = {
    sources: window.CAMERA_CENTER_SOURCES || [],
    selectedSourceId: null,
    slotOptions: [],
    savedPolygons: [],
    draftPoints: [],
    statusPoller: null,
    polygonPoller: null,
  };

  const elements = {
    form: document.getElementById("camera-source-form"),
    sourceName: document.getElementById("camera-source-name"),
    sourceType: document.getElementById("camera-source-type"),
    streamUrlField: document.getElementById("camera-stream-url-field"),
    streamUrlInput: document.getElementById("camera-stream-url"),
    deviceIndexField: document.getElementById("camera-device-index-field"),
    deviceIndexInput: document.getElementById("camera-device-index"),
    sourceList: document.getElementById("camera-source-list"),
    streamImage: document.getElementById("camera-stream-image"),
    overlayCanvas: document.getElementById("camera-overlay-canvas"),
    startButton: document.getElementById("camera-start-btn"),
    stopButton: document.getElementById("camera-stop-btn"),
    statusRunning: document.getElementById("camera-status-running"),
    statusDetections: document.getElementById("camera-status-detections"),
    statusFps: document.getElementById("camera-status-fps"),
    statusError: document.getElementById("camera-status-error"),
    slotSelect: document.getElementById("camera-slot-select"),
    pointsCount: document.getElementById("camera-points-count"),
    clearPoints: document.getElementById("camera-clear-points"),
    savePolygon: document.getElementById("camera-save-polygon"),
    polygonsList: document.getElementById("camera-polygons-list"),
  };

  function selectedSource() {
    return state.sources.find((source) => source.id === state.selectedSourceId);
  }

  function setSourceTypeMode() {
    const isIp = elements.sourceType.value === "ip";
    elements.streamUrlField.style.display = isIp ? "grid" : "none";
    elements.deviceIndexField.style.display = isIp ? "none" : "grid";
  }

  function renderSources() {
    if (!state.sources.length) {
      elements.sourceList.innerHTML = '<p class="text-muted" data-testid="camera-source-empty">No camera sources added yet.</p>';
      return;
    }

    elements.sourceList.innerHTML = state.sources
      .map((source) => {
        const active = source.id === state.selectedSourceId;
        return `
          <article class="card ${active ? "source-active" : ""}" data-testid="camera-source-card-${source.id}" style="padding:.8rem;">
            <div style="display:flex; justify-content:space-between; gap:.6rem; align-items:center; flex-wrap:wrap;">
              <div>
                <strong data-testid="camera-source-name-${source.id}">${source.name}</strong>
                <p class="text-muted" data-testid="camera-source-meta-${source.id}">${source.source_type === "webcam" ? `Webcam #${source.device_index ?? 0}` : source.stream_url}</p>
              </div>
              <div class="tabs">
                <button class="btn" data-action="select" data-source-id="${source.id}" data-testid="camera-source-select-${source.id}">${active ? "Selected" : "Select"}</button>
                <button class="btn" data-action="start" data-source-id="${source.id}" data-testid="camera-source-start-${source.id}">Start</button>
                <button class="btn danger" data-action="stop" data-source-id="${source.id}" data-testid="camera-source-stop-${source.id}">Stop</button>
                <button class="btn danger" data-action="delete" data-source-id="${source.id}" data-testid="camera-source-delete-${source.id}">Delete</button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");

    elements.sourceList.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", async () => {
        const action = button.getAttribute("data-action");
        const sourceId = Number(button.getAttribute("data-source-id"));
        if (action === "select") {
          selectSource(sourceId);
          return;
        }

        try {
          if (action === "start") {
            await window.ParkVision.fetchJSON(`/api/cameras/sources/${sourceId}/start`, { method: "POST" });
            window.ParkVision.showToast("Camera started");
          }
          if (action === "stop") {
            await window.ParkVision.fetchJSON(`/api/cameras/sources/${sourceId}/stop`, { method: "POST" });
            window.ParkVision.showToast("Camera stopped");
          }
          if (action === "delete") {
            if (!confirm("Delete this camera source?")) return;
            await window.ParkVision.fetchJSON(`/api/cameras/sources/${sourceId}`, { method: "DELETE" });
            if (state.selectedSourceId === sourceId) {
              state.selectedSourceId = null;
              resetViewer();
            }
            window.ParkVision.showToast("Camera source deleted");
          }
          await refreshSources();
        } catch (error) {
          window.ParkVision.showToast(error.message, "error");
        }
      });
    });
  }

  function resetViewer() {
    elements.streamImage.removeAttribute("src");
    const ctx = elements.overlayCanvas.getContext("2d");
    ctx.clearRect(0, 0, elements.overlayCanvas.width, elements.overlayCanvas.height);
    elements.statusRunning.textContent = "No";
    elements.statusDetections.textContent = "0";
    elements.statusFps.textContent = "0";
    elements.statusError.textContent = "";
    state.savedPolygons = [];
    state.draftPoints = [];
    elements.pointsCount.value = "0";
  }

  function syncCanvasSize() {
    const width = elements.streamImage.clientWidth || 1;
    const height = elements.streamImage.clientHeight || 1;
    elements.overlayCanvas.width = width;
    elements.overlayCanvas.height = height;
  }

  function drawPolygon(points, color, label = "") {
    const ctx = elements.overlayCanvas.getContext("2d");
    if (!points.length) return;
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) {
      ctx.lineTo(points[i][0], points[i][1]);
    }
    if (points.length > 2) ctx.closePath();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();

    points.forEach((point) => {
      ctx.beginPath();
      ctx.arc(point[0], point[1], 4, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    });

    if (label) {
      ctx.fillStyle = color;
      ctx.font = "13px Poppins";
      ctx.fillText(label, points[0][0] + 6, points[0][1] - 6);
    }
  }

  function renderOverlay() {
    syncCanvasSize();
    const ctx = elements.overlayCanvas.getContext("2d");
    ctx.clearRect(0, 0, elements.overlayCanvas.width, elements.overlayCanvas.height);

    state.savedPolygons.forEach((polygon) => {
      const pointsPx = polygon.points.map((point) => [
        point[0] * elements.overlayCanvas.width,
        point[1] * elements.overlayCanvas.height,
      ]);
      drawPolygon(pointsPx, "#5d6e96", polygon.slot_code);
    });

    drawPolygon(state.draftPoints, "#f26c4f", "Draft");
  }

  function renderSavedPolygons() {
    if (!state.savedPolygons.length) {
      elements.polygonsList.innerHTML = '<p class="text-muted" data-testid="camera-polygon-empty">No slot polygons saved yet.</p>';
      return;
    }

    elements.polygonsList.innerHTML = state.savedPolygons
      .map(
        (polygon) => `
          <article class="card" style="padding:.7rem; display:flex; justify-content:space-between; align-items:center; gap:.6rem;" data-testid="camera-polygon-item-${polygon.slot_id}">
            <div>
              <strong data-testid="camera-polygon-slot-${polygon.slot_id}">${polygon.slot_code}</strong>
              <p class="text-muted" data-testid="camera-polygon-points-${polygon.slot_id}">${polygon.points.length} points mapped</p>
            </div>
            <button class="btn danger" data-delete-polygon="${polygon.slot_id}" data-testid="camera-polygon-delete-${polygon.slot_id}">Delete</button>
          </article>
        `,
      )
      .join("");

    elements.polygonsList.querySelectorAll("[data-delete-polygon]").forEach((button) => {
      button.addEventListener("click", async () => {
        const slotId = Number(button.getAttribute("data-delete-polygon"));
        if (!state.selectedSourceId) return;
        try {
          await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/polygons/${slotId}`, {
            method: "DELETE",
          });
          window.ParkVision.showToast("Polygon deleted");
          await refreshPolygons();
        } catch (error) {
          window.ParkVision.showToast(error.message, "error");
        }
      });
    });
  }

  function renderSlotOptions() {
    elements.slotSelect.innerHTML = state.slotOptions
      .map((slot) => `<option value="${slot.id}">${slot.slot_code} (${slot.zone}/${slot.floor})</option>`)
      .join("");
  }

  async function refreshSlots() {
    const data = await window.ParkVision.fetchJSON("/api/cameras/slots");
    state.slotOptions = data.slots;
    renderSlotOptions();
  }

  async function refreshSources() {
    const data = await window.ParkVision.fetchJSON("/api/cameras/sources");
    state.sources = data.sources;
    renderSources();
  }

  async function refreshPolygons() {
    if (!state.selectedSourceId) return;
    const data = await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/polygons`);
    state.savedPolygons = data.polygons;
    renderSavedPolygons();
    renderOverlay();
  }

  async function refreshStatus() {
    if (!state.selectedSourceId) return;
    try {
      const data = await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/status`);
      elements.statusRunning.textContent = data.status.running ? "Yes" : "No";
      elements.statusDetections.textContent = String(data.status.detections_count || 0);
      elements.statusFps.textContent = String(data.status.fps || 0);
      elements.statusError.textContent = data.status.last_error || "";
    } catch (error) {
      elements.statusError.textContent = error.message;
    }
  }

  function selectSource(sourceId) {
    state.selectedSourceId = sourceId;
    state.draftPoints = [];
    elements.pointsCount.value = "0";
    renderSources();

    const src = `/api/cameras/sources/${sourceId}/stream?t=${Date.now()}`;
    elements.streamImage.src = src;
    refreshPolygons().catch((error) => window.ParkVision.showToast(error.message, "error"));
    refreshStatus().catch(() => {});

    if (state.statusPoller) clearInterval(state.statusPoller);
    state.statusPoller = setInterval(refreshStatus, 1200);

    if (state.polygonPoller) clearInterval(state.polygonPoller);
    state.polygonPoller = setInterval(refreshPolygons, 2500);
  }

  async function addSource(event) {
    event.preventDefault();
    const payload = {
      name: elements.sourceName.value,
      source_type: elements.sourceType.value,
      stream_url: elements.sourceType.value === "ip" ? elements.streamUrlInput.value : null,
      device_index:
        elements.sourceType.value === "webcam" ? Number(elements.deviceIndexInput.value || 0) : null,
    };

    try {
      await window.ParkVision.fetchJSON("/api/cameras/sources", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      window.ParkVision.showToast("Camera source added");
      elements.form.reset();
      elements.deviceIndexInput.value = "0";
      setSourceTypeMode();
      await refreshSources();
    } catch (error) {
      window.ParkVision.showToast(error.message, "error");
    }
  }

  function setupOverlayClicks() {
    elements.overlayCanvas.addEventListener("click", (event) => {
      if (!state.selectedSourceId) {
        window.ParkVision.showToast("Select a camera source first", "error");
        return;
      }

      const rect = elements.overlayCanvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      state.draftPoints.push([x, y]);
      elements.pointsCount.value = String(state.draftPoints.length);
      renderOverlay();
    });

    elements.streamImage.addEventListener("load", () => {
      renderOverlay();
    });

    window.addEventListener("resize", renderOverlay);
  }

  function clearDraftPoints() {
    state.draftPoints = [];
    elements.pointsCount.value = "0";
    renderOverlay();
  }

  async function savePolygon() {
    if (!state.selectedSourceId) {
      window.ParkVision.showToast("Select a camera source first", "error");
      return;
    }
    if (state.draftPoints.length < 3) {
      window.ParkVision.showToast("Please add at least 3 points", "error");
      return;
    }

    const normalizedPoints = state.draftPoints.map((point) => [
      point[0] / elements.overlayCanvas.width,
      point[1] / elements.overlayCanvas.height,
    ]);

    const payload = {
      slot_id: Number(elements.slotSelect.value),
      points: normalizedPoints,
    };

    try {
      await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/polygons`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      window.ParkVision.showToast("Polygon saved");
      clearDraftPoints();
      await refreshPolygons();
    } catch (error) {
      window.ParkVision.showToast(error.message, "error");
    }
  }

  async function startSelectedCamera() {
    if (!state.selectedSourceId) {
      window.ParkVision.showToast("Select source first", "error");
      return;
    }
    try {
      await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/start`, { method: "POST" });
      window.ParkVision.showToast("Camera started");
      await refreshSources();
      await refreshStatus();
    } catch (error) {
      window.ParkVision.showToast(error.message, "error");
    }
  }

  async function stopSelectedCamera() {
    if (!state.selectedSourceId) {
      window.ParkVision.showToast("Select source first", "error");
      return;
    }
    try {
      await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/stop`, { method: "POST" });
      window.ParkVision.showToast("Camera stopped");
      await refreshSources();
      await refreshStatus();
    } catch (error) {
      window.ParkVision.showToast(error.message, "error");
    }
  }

  function bindEvents() {
    elements.sourceType.addEventListener("change", setSourceTypeMode);
    elements.form.addEventListener("submit", addSource);
    elements.clearPoints.addEventListener("click", clearDraftPoints);
    elements.savePolygon.addEventListener("click", savePolygon);
    elements.startButton.addEventListener("click", startSelectedCamera);
    elements.stopButton.addEventListener("click", stopSelectedCamera);
    setupOverlayClicks();
  }

  async function init() {
    bindEvents();
    setSourceTypeMode();
    await refreshSlots();
    await refreshSources();

    if (state.sources.length) {
      selectSource(state.sources[0].id);
    }
  }

  init().catch((error) => {
    window.ParkVision.showToast(error.message, "error");
  });
})();
