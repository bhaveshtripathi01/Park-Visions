(function () {
  const root = document.getElementById("camera-center-page");
  if (!root) return;

  const state = {
    sources: window.CAMERA_CENTER_SOURCES || [],
    selectedSourceId: null,
    slotOptions: [],
    savedPolygons: [],
    draftPoints: [],
    latestDetections: [],
    occupiedSlotCodes: [],
    statusPoller: null,
    polygonPoller: null,
    browserStream: null,
    browserFrameTimer: null,
    browserCaptureBusy: false,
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
    browserVideo: document.getElementById("camera-browser-video"),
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

  const captureCanvas = document.createElement("canvas");

  function selectedSource() {
    return state.sources.find((source) => source.id === state.selectedSourceId);
  }

  function sourceMeta(source) {
    if (source.source_type === "browser") return "Laptop browser camera";
    if (source.source_type === "webcam") return `Server webcam #${source.device_index ?? 0}`;
    return source.stream_url || "IP camera";
  }

  function setSourceTypeMode() {
    const type = elements.sourceType.value;
    elements.streamUrlField.style.display = type === "ip" ? "grid" : "none";
    elements.deviceIndexField.style.display = type === "webcam" ? "grid" : "none";
  }

  function updateStatusUI(status = {}) {
    elements.statusRunning.textContent = status.running ? "Yes" : "No";
    elements.statusDetections.textContent = String(status.detections_count || 0);
    elements.statusFps.textContent = String(status.fps || 0);
    elements.statusError.textContent = status.last_error || "";
    state.occupiedSlotCodes = status.occupied_slots || [];
  }

  function stopBrowserCaptureLoop() {
    if (state.browserFrameTimer) {
      clearInterval(state.browserFrameTimer);
      state.browserFrameTimer = null;
    }
  }

  function stopBrowserStream() {
    stopBrowserCaptureLoop();
    if (state.browserStream) {
      state.browserStream.getTracks().forEach((track) => track.stop());
      state.browserStream = null;
    }
    elements.browserVideo.pause();
    elements.browserVideo.srcObject = null;
  }

  async function startBrowserStream() {
    if (state.browserStream) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      window.ParkVision.showToast("Browser camera is not supported in this browser", "error");
      return false;
    }

    try {
      state.browserStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          facingMode: "environment",
        },
        audio: false,
      });
      elements.browserVideo.srcObject = state.browserStream;
      await elements.browserVideo.play();
      return true;
    } catch (error) {
      window.ParkVision.showToast("Unable to access laptop camera. Please allow permission.", "error");
      return false;
    }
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
                <p class="text-muted" data-testid="camera-source-meta-${source.id}">${sourceMeta(source)}</p>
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
            if (state.selectedSourceId === sourceId && selectedSource()?.source_type === "browser") {
              const ok = await startBrowserStream();
              if (ok) startBrowserCaptureLoop();
            }
            window.ParkVision.showToast("Camera started");
          }

          if (action === "stop") {
            await window.ParkVision.fetchJSON(`/api/cameras/sources/${sourceId}/stop`, { method: "POST" });
            if (state.selectedSourceId === sourceId && selectedSource()?.source_type === "browser") {
              stopBrowserStream();
            }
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
          await refreshStatus();
        } catch (error) {
          window.ParkVision.showToast(error.message, "error");
        }
      });
    });
  }

  function resetViewer() {
    stopBrowserStream();
    elements.streamImage.removeAttribute("src");
    elements.streamImage.style.display = "block";
    elements.browserVideo.style.display = "none";
    state.latestDetections = [];
    state.occupiedSlotCodes = [];
    const ctx = elements.overlayCanvas.getContext("2d");
    ctx.clearRect(0, 0, elements.overlayCanvas.width, elements.overlayCanvas.height);
    updateStatusUI();
    state.savedPolygons = [];
    state.draftPoints = [];
    elements.pointsCount.value = "0";
  }

  function syncCanvasSize() {
    const source = selectedSource();
    const baseEl = source?.source_type === "browser" ? elements.browserVideo : elements.streamImage;
    const width = baseEl.clientWidth || elements.overlayCanvas.clientWidth || 1;
    const height = baseEl.clientHeight || elements.overlayCanvas.clientHeight || 1;
    elements.overlayCanvas.width = width;
    elements.overlayCanvas.height = height;
  }

  function drawPolygon(points, color, label = "", fillColor = null) {
    const ctx = elements.overlayCanvas.getContext("2d");
    if (!points.length) return;
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i][0], points[i][1]);
    if (points.length > 2) ctx.closePath();

    if (fillColor && points.length > 2) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }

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

  function drawDetections() {
    const source = selectedSource();
    if (!source || source.source_type !== "browser") return;
    const ctx = elements.overlayCanvas.getContext("2d");
    state.latestDetections.forEach((item, index) => {
      const [x1, y1, x2, y2] = item.bbox;
      const rx1 = x1 * elements.overlayCanvas.width;
      const ry1 = y1 * elements.overlayCanvas.height;
      const rw = (x2 - x1) * elements.overlayCanvas.width;
      const rh = (y2 - y1) * elements.overlayCanvas.height;
      ctx.strokeStyle = "#f26c4f";
      ctx.lineWidth = 2;
      ctx.strokeRect(rx1, ry1, rw, rh);
      ctx.fillStyle = "#f26c4f";
      ctx.font = "12px Poppins";
      ctx.fillText(`${item.label} ${item.conf}`, rx1 + 4, Math.max(16, ry1 - 4));
      if (index > 20) return;
    });
  }

  function drawSummaryBar() {
    const total = state.savedPolygons.length;
    if (!total) return;

    const occupied = state.savedPolygons.filter((polygon) => state.occupiedSlotCodes.includes(polygon.slot_code)).length;
    const free = Math.max(total - occupied, 0);

    const ctx = elements.overlayCanvas.getContext("2d");
    const width = 210;
    const height = 38;
    const x = 14;
    const y = 14;

    ctx.fillStyle = "#57bf7a";
    ctx.fillRect(x, y, width, height);
    ctx.fillStyle = "#ffffff";
    ctx.font = "700 18px Poppins";
    ctx.fillText(`Free: ${free}/${total}`, x + 12, y + 25);
  }

  function renderOverlay() {
    syncCanvasSize();
    const ctx = elements.overlayCanvas.getContext("2d");
    ctx.clearRect(0, 0, elements.overlayCanvas.width, elements.overlayCanvas.height);

    state.savedPolygons.forEach((polygon) => {
      const isOccupied = state.occupiedSlotCodes.includes(polygon.slot_code);
      const strokeColor = isOccupied ? "#e76f65" : "#57bf7a";
      const fillColor = isOccupied ? "rgba(231,111,101,0.14)" : "rgba(87,191,122,0.14)";
      const pointsPx = polygon.points.map((point) => [
        point[0] * elements.overlayCanvas.width,
        point[1] * elements.overlayCanvas.height,
      ]);
      drawPolygon(pointsPx, strokeColor, `${polygon.slot_code}`, fillColor);
    });

    drawPolygon(state.draftPoints, "#f26c4f", "Draft");
    drawDetections();
    drawSummaryBar();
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
      updateStatusUI(data.status);
    } catch (error) {
      elements.statusError.textContent = error.message;
    }
  }

  async function sendBrowserFrame() {
    const source = selectedSource();
    if (!source || source.source_type !== "browser" || !source.is_active) return;
    if (!state.browserStream || state.browserCaptureBusy) return;

    const vw = elements.browserVideo.videoWidth;
    const vh = elements.browserVideo.videoHeight;
    if (!vw || !vh) return;

    state.browserCaptureBusy = true;
    try {
      captureCanvas.width = vw;
      captureCanvas.height = vh;
      const c2d = captureCanvas.getContext("2d");
      c2d.drawImage(elements.browserVideo, 0, 0, vw, vh);
      const dataUrl = captureCanvas.toDataURL("image/jpeg", 0.72);
      const frameBase64 = dataUrl.split(",")[1];

      const result = await window.ParkVision.fetchJSON(`/api/cameras/sources/${source.id}/browser-frame`, {
        method: "POST",
        body: JSON.stringify({ frame_base64: frameBase64 }),
      });

      state.latestDetections = result.inference?.detections || [];
      updateStatusUI(result.status || {});
      renderOverlay();
    } catch (error) {
      elements.statusError.textContent = error.message;
    } finally {
      state.browserCaptureBusy = false;
    }
  }

  function startBrowserCaptureLoop() {
    stopBrowserCaptureLoop();
    state.browserFrameTimer = setInterval(() => {
      sendBrowserFrame();
    }, 500);
    sendBrowserFrame();
  }

  async function configureViewerForSelection() {
    const source = selectedSource();
    if (!source) return;

    state.latestDetections = [];
    if (source.source_type === "browser") {
      elements.streamImage.style.display = "none";
      elements.browserVideo.style.display = "block";
      elements.streamImage.removeAttribute("src");
    } else {
      stopBrowserStream();
      elements.streamImage.style.display = "block";
      elements.browserVideo.style.display = "none";
      elements.streamImage.src = `/api/cameras/sources/${source.id}/stream?t=${Date.now()}`;
    }

    renderOverlay();
  }

  async function selectSource(sourceId) {
    state.selectedSourceId = sourceId;
    state.draftPoints = [];
    elements.pointsCount.value = "0";
    renderSources();

    await configureViewerForSelection();
    await refreshPolygons();
    await refreshStatus();

    if (state.statusPoller) clearInterval(state.statusPoller);
    state.statusPoller = setInterval(refreshStatus, 1300);

    if (state.polygonPoller) clearInterval(state.polygonPoller);
    state.polygonPoller = setInterval(refreshPolygons, 3000);
  }

  async function addSource(event) {
    event.preventDefault();
    const sourceType = elements.sourceType.value;
    const payload = {
      name: elements.sourceName.value,
      source_type: sourceType,
      stream_url: sourceType === "ip" ? elements.streamUrlInput.value : null,
      device_index: sourceType === "webcam" ? Number(elements.deviceIndexInput.value || 0) : null,
    };

    try {
      await window.ParkVision.fetchJSON("/api/cameras/sources", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      window.ParkVision.showToast("Camera source added");
      elements.form.reset();
      elements.sourceType.value = "browser";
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

    elements.streamImage.addEventListener("load", renderOverlay);
    elements.browserVideo.addEventListener("loadedmetadata", renderOverlay);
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

    try {
      await window.ParkVision.fetchJSON(`/api/cameras/sources/${state.selectedSourceId}/polygons`, {
        method: "POST",
        body: JSON.stringify({ slot_id: Number(elements.slotSelect.value), points: normalizedPoints }),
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
      const source = selectedSource();
      if (source?.source_type === "browser") {
        const ok = await startBrowserStream();
        if (ok) startBrowserCaptureLoop();
      } else {
        elements.streamImage.src = `/api/cameras/sources/${state.selectedSourceId}/stream?t=${Date.now()}`;
      }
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
      if (selectedSource()?.source_type === "browser") {
        stopBrowserStream();
      }
      state.latestDetections = [];
      renderOverlay();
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
    elements.sourceType.value = "browser";
    setSourceTypeMode();
    await refreshSlots();
    await refreshSources();

    if (state.sources.length) {
      await selectSource(state.sources[0].id);
    }
  }

  init().catch((error) => {
    window.ParkVision.showToast(error.message, "error");
  });
})();
