import asyncio
import json
import threading
import time
from dataclasses import dataclass, field
from types import SimpleNamespace

import cv2
import numpy as np
from sqlalchemy.orm import Session

from database import SessionLocal
from models import ParkingSlot, SlotPolygonMapping
from services.slot_service import get_live_counts, serialize_slot, slot_manager

try:
    from ultralytics import YOLO
except Exception:  # pragma: no cover
    YOLO = None


VEHICLE_CLASS_IDS = [2, 3, 5, 7]


@dataclass
class CameraPipeline:
    source_id: int
    source_type: str
    stream_url: str | None
    device_index: int | None
    running: bool = False
    last_error: str | None = None
    detections_count: int = 0
    occupied_slots: list[str] = field(default_factory=list)
    latest_frame: bytes | None = None
    latest_frame_size: tuple[int, int] = (0, 0)
    fps: float = 0.0
    thread: threading.Thread | None = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)


class CameraService:
    def __init__(self):
        self.pipelines: dict[int, CameraPipeline] = {}
        self.browser_runtime: dict[int, dict] = {}
        self.model = None
        self.main_loop = None
        self.placeholder_frame = self._create_placeholder_frame()
        self._load_model()

    @staticmethod
    def _create_placeholder_frame():
        frame = np.full((420, 720, 3), 245, dtype=np.uint8)
        cv2.putText(frame, "Camera feed not available", (150, 190), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (95, 110, 150), 2)
        cv2.putText(frame, "Check source and click Start", (170, 230), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (140, 150, 170), 2)
        ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
        return encoded.tobytes() if ok else b""

    def _load_model(self):
        if YOLO is None:
            return
        try:
            self.model = YOLO("yolov8n.pt")
        except Exception:
            self.model = None

    def set_event_loop(self, loop: asyncio.AbstractEventLoop):
        self.main_loop = loop

    def has_running_pipelines(self) -> bool:
        return any(p.running for p in self.pipelines.values())

    def get_pipeline(self, source_id: int) -> CameraPipeline | None:
        return self.pipelines.get(source_id)

    def get_or_create_pipeline(
        self,
        source_id: int,
        source_type: str,
        stream_url: str | None,
        device_index: int | None,
    ):
        pipeline = self.pipelines.get(source_id)
        if pipeline:
            pipeline.source_type = source_type
            pipeline.stream_url = stream_url
            pipeline.device_index = device_index
            return pipeline

        pipeline = CameraPipeline(
            source_id=source_id,
            source_type=source_type,
            stream_url=stream_url,
            device_index=device_index,
        )
        self.pipelines[source_id] = pipeline
        return pipeline

    def start_pipeline(
        self,
        source_id: int,
        source_type: str,
        stream_url: str | None,
        device_index: int | None,
    ):
        pipeline = self.get_or_create_pipeline(source_id, source_type, stream_url, device_index)
        if pipeline.running:
            return pipeline

        pipeline.stop_event.clear()
        pipeline.running = True
        pipeline.last_error = None
        pipeline.thread = threading.Thread(target=self._run_pipeline, args=(pipeline,), daemon=True)
        pipeline.thread.start()
        return pipeline

    def stop_pipeline(self, source_id: int):
        pipeline = self.pipelines.get(source_id)
        if not pipeline:
            return
        pipeline.running = False
        pipeline.stop_event.set()

    def stop_all(self):
        for source_id in list(self.pipelines.keys()):
            self.stop_pipeline(source_id)

    def remove_pipeline(self, source_id: int):
        self.stop_pipeline(source_id)
        self.pipelines.pop(source_id, None)
        self.browser_runtime.pop(source_id, None)

    def set_browser_active(self, source_id: int, active: bool):
        current = self.browser_runtime.get(
            source_id,
            {
                "running": False,
                "model_loaded": self.model is not None,
                "detections_count": 0,
                "occupied_slots": [],
                "fps": 0,
                "last_error": None,
                "frame_size": {"width": 0, "height": 0},
            },
        )
        current["running"] = active
        if not active:
            current["detections_count"] = 0
            current["fps"] = 0
            current["last_error"] = None
        self.browser_runtime[source_id] = current

    def process_browser_frame(self, source_id: int, frame_bytes: bytes):
        frame_array = np.frombuffer(frame_bytes, dtype=np.uint8)
        frame = cv2.imdecode(frame_array, cv2.IMREAD_COLOR)
        if frame is None:
            raise ValueError("Invalid frame")

        start = time.time()
        detections = self._predict_vehicles(frame)

        runtime_stub = SimpleNamespace(source_id=source_id, occupied_slots=[])
        self._update_slot_status_from_camera(runtime_stub, frame, detections)

        frame_h, frame_w = frame.shape[:2]
        response_detections = []
        for det in detections:
            x1, y1, x2, y2 = det["bbox"]
            response_detections.append(
                {
                    "label": det["label"],
                    "conf": round(det["conf"], 3),
                    "bbox": [
                        x1 / frame_w,
                        y1 / frame_h,
                        x2 / frame_w,
                        y2 / frame_h,
                    ],
                }
            )

        elapsed = max(0.001, time.time() - start)
        fps = round(1.0 / elapsed, 2)
        self.browser_runtime[source_id] = {
            "running": True,
            "model_loaded": self.model is not None,
            "detections_count": len(detections),
            "occupied_slots": runtime_stub.occupied_slots,
            "fps": fps,
            "last_error": None,
            "frame_size": {"width": frame_w, "height": frame_h},
        }

        return {
            "detections": response_detections,
            "occupied_slots": runtime_stub.occupied_slots,
            "fps": fps,
            "detections_count": len(detections),
        }

    def _open_capture(self, pipeline: CameraPipeline):
        if pipeline.source_type == "webcam":
            index = pipeline.device_index if pipeline.device_index is not None else 0
            return cv2.VideoCapture(index)
        if pipeline.stream_url:
            return cv2.VideoCapture(pipeline.stream_url)
        return None

    def _predict_vehicles(self, frame):
        if self.model is None:
            return []

        try:
            result = self.model.predict(
                source=frame,
                verbose=False,
                conf=0.35,
                classes=VEHICLE_CLASS_IDS,
                imgsz=640,
            )[0]
            detections = []
            for box in result.boxes:
                x1, y1, x2, y2 = [int(v) for v in box.xyxy[0].tolist()]
                conf = float(box.conf[0])
                cls_id = int(box.cls[0])
                label = result.names.get(cls_id, "vehicle")
                detections.append(
                    {
                        "bbox": (x1, y1, x2, y2),
                        "conf": conf,
                        "label": label,
                    }
                )
            return detections
        except Exception:
            return []

    def _get_polygons(self, db: Session, source_id: int):
        mappings = (
            db.query(SlotPolygonMapping)
            .filter(SlotPolygonMapping.camera_source_id == source_id)
            .all()
        )
        data = []
        for mapping in mappings:
            try:
                points = json.loads(mapping.points_json)
            except Exception:
                continue
            data.append(
                {
                    "slot_id": mapping.slot_id,
                    "slot_code": mapping.slot.slot_code,
                    "points": points,
                }
            )
        return data

    @staticmethod
    def _is_bbox_inside_polygon(bbox, polygon_px):
        x1, y1, x2, y2 = bbox
        center_x = int((x1 + x2) / 2)
        center_y = int((y1 + y2) / 2)
        contour = np.array(polygon_px, dtype=np.int32)
        return cv2.pointPolygonTest(contour, (center_x, center_y), False) >= 0

    def _update_slot_status_from_camera(self, pipeline: CameraPipeline, frame, detections):
        db = SessionLocal()
        try:
            polygons = self._get_polygons(db, pipeline.source_id)
            if not polygons:
                return []

            frame_h, frame_w = frame.shape[:2]
            changed_slots = []
            occupied_codes = []

            for mapping in polygons:
                polygon_px = [
                    [int(point[0] * frame_w), int(point[1] * frame_h)]
                    for point in mapping["points"]
                ]

                is_occupied = any(
                    self._is_bbox_inside_polygon(det["bbox"], polygon_px) for det in detections
                )

                slot = db.query(ParkingSlot).filter(ParkingSlot.id == mapping["slot_id"]).first()
                if not slot:
                    continue

                if is_occupied:
                    occupied_codes.append(slot.slot_code)

                target_status = slot.status
                if slot.status == "reserved" and not is_occupied:
                    target_status = "reserved"
                else:
                    target_status = "occupied" if is_occupied else "available"

                if slot.status != target_status:
                    slot.status = target_status
                    changed_slots.append(slot)

                # BGR colors: occupied=red, free=green
                color = (95, 95, 230) if is_occupied else (87, 191, 122)
                overlay = frame.copy()
                cv2.fillPoly(overlay, [np.array(polygon_px, dtype=np.int32)], color)
                cv2.addWeighted(overlay, 0.16, frame, 0.84, 0, frame)
                cv2.polylines(frame, [np.array(polygon_px, dtype=np.int32)], True, color, 2)
                cv2.putText(
                    frame,
                    f"{slot.slot_code}",
                    (polygon_px[0][0], max(16, polygon_px[0][1] - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.45,
                    color,
                    1,
                    cv2.LINE_AA,
                )

            pipeline.occupied_slots = occupied_codes

            total_mapped = len(polygons)
            if total_mapped > 0:
                free_count = max(total_mapped - len(occupied_codes), 0)
                cv2.rectangle(frame, (16, 16), (272, 62), (87, 191, 122), -1)
                cv2.putText(
                    frame,
                    f"Free: {free_count}/{total_mapped}",
                    (28, 47),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.8,
                    (255, 255, 255),
                    2,
                    cv2.LINE_AA,
                )

            if changed_slots:
                db.commit()
                counts = get_live_counts(db)
                if self.main_loop:
                    for slot in changed_slots:
                        payload = {
                            "type": "slot_update",
                            "slot": serialize_slot(slot),
                            "counts": counts,
                            "source": "camera_ai",
                        }
                        asyncio.run_coroutine_threadsafe(slot_manager.broadcast(payload), self.main_loop)

            return changed_slots
        finally:
            db.close()

    def _run_pipeline(self, pipeline: CameraPipeline):
        capture = self._open_capture(pipeline)
        if capture is None or not capture.isOpened():
            pipeline.last_error = "Unable to open camera source"
            pipeline.running = False
            if capture:
                capture.release()
            return

        last_status_update = 0.0
        frame_counter = 0
        start_time = time.time()

        while not pipeline.stop_event.is_set() and pipeline.running:
            ok, frame = capture.read()
            if not ok or frame is None:
                pipeline.last_error = "Camera frame unavailable"
                if pipeline.source_type != "webcam":
                    time.sleep(0.25)
                    capture.release()
                    capture = self._open_capture(pipeline)
                    if capture is None or not capture.isOpened():
                        pipeline.running = False
                        pipeline.last_error = "Stream disconnected"
                        break
                    continue
                time.sleep(0.06)
                continue

            detections = self._predict_vehicles(frame)
            pipeline.detections_count = len(detections)

            for det in detections:
                x1, y1, x2, y2 = det["bbox"]
                cv2.rectangle(frame, (x1, y1), (x2, y2), (242, 108, 79), 2)
                cv2.putText(
                    frame,
                    f"{det['label']} {det['conf']:.2f}",
                    (x1, max(20, y1 - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.45,
                    (79, 97, 135),
                    1,
                    cv2.LINE_AA,
                )

            now = time.time()
            if now - last_status_update >= 0.5:
                self._update_slot_status_from_camera(pipeline, frame, detections)
                last_status_update = now

            frame_counter += 1
            elapsed = max(0.001, now - start_time)
            pipeline.fps = frame_counter / elapsed

            ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 70])
            if ok:
                with pipeline.lock:
                    pipeline.latest_frame = encoded.tobytes()
                    pipeline.latest_frame_size = (frame.shape[1], frame.shape[0])

        capture.release()
        pipeline.running = False

    def get_status(self, source_id: int):
        pipeline = self.pipelines.get(source_id)
        if pipeline:
            return {
                "running": pipeline.running,
                "model_loaded": self.model is not None,
                "detections_count": pipeline.detections_count,
                "occupied_slots": pipeline.occupied_slots,
                "fps": round(pipeline.fps, 2),
                "last_error": pipeline.last_error,
                "frame_size": {
                    "width": pipeline.latest_frame_size[0],
                    "height": pipeline.latest_frame_size[1],
                },
            }

        browser_status = self.browser_runtime.get(source_id)
        if browser_status:
            return browser_status

        return {
            "running": False,
            "model_loaded": self.model is not None,
            "detections_count": 0,
            "occupied_slots": [],
            "fps": 0,
            "last_error": None,
            "frame_size": {"width": 0, "height": 0},
        }

    def frame_generator(self, source_id: int):
        while True:
            pipeline = self.pipelines.get(source_id)
            if pipeline and pipeline.latest_frame:
                with pipeline.lock:
                    frame = pipeline.latest_frame
            else:
                frame = self.placeholder_frame

            if frame:
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + frame + b"\r\n"
            else:
                time.sleep(0.08)
            time.sleep(0.08)


camera_service = CameraService()
