import json
import time
import base64

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from auth import get_current_user, sanitize_text, verify_csrf
from database import get_db
from models import CameraSource, ParkingSlot, SlotPolygonMapping, User
from schemas import BrowserFrameRequest, CameraSourceCreateRequest, SlotPolygonSaveRequest
from services.camera_service import camera_service


router = APIRouter(prefix="/api/cameras", tags=["camera-ai"])


def source_payload(source: CameraSource):
    status = camera_service.get_status(source.id)
    return {
        "id": source.id,
        "name": source.name,
        "source_type": source.source_type,
        "stream_url": source.stream_url,
        "device_index": source.device_index,
        "is_active": source.is_active,
        "status": status,
    }


def sync_runtime_flag(source: CameraSource):
    runtime_status = camera_service.get_status(source.id)
    source.is_active = runtime_status["running"]
    return runtime_status


@router.get("/slots")
async def mapping_slots(
    db: Session = Depends(get_db),
    _: User = Depends(get_current_user),
):
    slots = db.query(ParkingSlot).order_by(ParkingSlot.zone, ParkingSlot.id).all()
    return {
        "slots": [
            {
                "id": slot.id,
                "slot_code": slot.slot_code,
                "zone": slot.zone,
                "floor": slot.floor,
                "slot_type": slot.slot_type,
                "status": slot.status,
            }
            for slot in slots
        ]
    }


@router.get("/sources")
async def list_sources(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    sources = db.query(CameraSource).filter(CameraSource.user_id == current_user.id).all()
    changed = False
    for source in sources:
        runtime = camera_service.get_status(source.id)
        if source.is_active != runtime["running"]:
            source.is_active = runtime["running"]
            changed = True
    if changed:
        db.commit()

    return {"sources": [source_payload(source) for source in sources]}


@router.post("/sources")
async def create_source(
    payload: CameraSourceCreateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source_type = sanitize_text(payload.source_type).lower()
    if source_type not in {"webcam", "ip", "browser"}:
        raise HTTPException(status_code=400, detail="source_type must be webcam, ip, or browser")

    if source_type == "webcam" and payload.device_index is None:
        raise HTTPException(status_code=400, detail="device_index is required for webcam source")

    if source_type == "ip" and not payload.stream_url:
        raise HTTPException(status_code=400, detail="stream_url is required for ip source")

    if source_type == "browser":
        payload.device_index = None
        payload.stream_url = None

    source = CameraSource(
        user_id=current_user.id,
        name=sanitize_text(payload.name),
        source_type=source_type,
        stream_url=sanitize_text(payload.stream_url) if payload.stream_url else None,
        device_index=payload.device_index,
        is_active=False,
    )
    db.add(source)
    db.commit()
    db.refresh(source)
    return {"message": "Camera source added", "source": source_payload(source)}


@router.delete("/sources/{source_id}")
async def delete_source(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    camera_service.remove_pipeline(source.id)
    db.delete(source)
    db.commit()
    return {"message": "Camera source deleted"}


@router.post("/sources/{source_id}/start")
async def start_source(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    if source.source_type == "browser":
        camera_service.set_browser_active(source.id, True)
        source.is_active = True
    else:
        camera_service.start_pipeline(source.id, source.source_type, source.stream_url, source.device_index)
        time.sleep(0.35)
        source.is_active = camera_service.get_status(source.id)["running"]
    db.commit()
    return {"message": "Camera started", "source": source_payload(source)}


@router.post("/sources/{source_id}/stop")
async def stop_source(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    if source.source_type == "browser":
        camera_service.set_browser_active(source.id, False)
    else:
        camera_service.stop_pipeline(source.id)
    source.is_active = False
    db.commit()
    return {"message": "Camera stopped", "source": source_payload(source)}


@router.get("/sources/{source_id}/status")
async def source_status(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    runtime = sync_runtime_flag(source)
    db.commit()

    payload = source_payload(source)
    payload["status"] = runtime
    return payload


@router.get("/sources/{source_id}/stream")
async def source_stream(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    return StreamingResponse(
        camera_service.frame_generator(source_id),
        media_type="multipart/x-mixed-replace; boundary=frame",
    )


@router.post("/sources/{source_id}/browser-frame")
async def browser_frame_inference(
    source_id: int,
    payload: BrowserFrameRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    if source.source_type != "browser":
        raise HTTPException(status_code=400, detail="browser-frame endpoint supports only browser camera source")

    if not source.is_active:
        raise HTTPException(status_code=400, detail="Start browser camera source first")

    try:
        frame_bytes = base64.b64decode(payload.frame_base64)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Invalid frame payload") from exc

    try:
        inference = camera_service.process_browser_frame(source_id, frame_bytes)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    status = camera_service.get_status(source_id)
    return {
        "message": "Frame processed",
        "status": status,
        "inference": inference,
    }


@router.get("/sources/{source_id}/polygons")
async def list_polygons(
    source_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    mappings = (
        db.query(SlotPolygonMapping)
        .filter(SlotPolygonMapping.camera_source_id == source_id)
        .all()
    )

    return {
        "polygons": [
            {
                "slot_id": mapping.slot_id,
                "slot_code": mapping.slot.slot_code,
                "points": json.loads(mapping.points_json),
            }
            for mapping in mappings
        ]
    }


@router.post("/sources/{source_id}/polygons")
async def save_polygon(
    source_id: int,
    payload: SlotPolygonSaveRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    slot = db.query(ParkingSlot).filter(ParkingSlot.id == payload.slot_id).first()
    if not slot:
        raise HTTPException(status_code=404, detail="Slot not found")

    if len(payload.points) < 3:
        raise HTTPException(status_code=400, detail="Polygon needs at least 3 points")

    for point in payload.points:
        if len(point) != 2:
            raise HTTPException(status_code=400, detail="Each polygon point must have [x, y]")
        if point[0] < 0 or point[0] > 1 or point[1] < 0 or point[1] > 1:
            raise HTTPException(status_code=400, detail="Polygon points must be normalized between 0 and 1")

    mapping = (
        db.query(SlotPolygonMapping)
        .filter(
            SlotPolygonMapping.camera_source_id == source_id,
            SlotPolygonMapping.slot_id == payload.slot_id,
        )
        .first()
    )

    if not mapping:
        mapping = SlotPolygonMapping(
            camera_source_id=source_id,
            slot_id=payload.slot_id,
            points_json=json.dumps(payload.points),
        )
        db.add(mapping)
    else:
        mapping.points_json = json.dumps(payload.points)

    db.commit()
    return {"message": f"Polygon saved for slot {slot.slot_code}"}


@router.delete("/sources/{source_id}/polygons/{slot_id}")
async def delete_polygon(
    source_id: int,
    slot_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    _: None = Depends(verify_csrf),
):
    source = (
        db.query(CameraSource)
        .filter(CameraSource.id == source_id, CameraSource.user_id == current_user.id)
        .first()
    )
    if not source:
        raise HTTPException(status_code=404, detail="Camera source not found")

    mapping = (
        db.query(SlotPolygonMapping)
        .filter(
            SlotPolygonMapping.camera_source_id == source_id,
            SlotPolygonMapping.slot_id == slot_id,
        )
        .first()
    )
    if not mapping:
        raise HTTPException(status_code=404, detail="Polygon mapping not found")

    db.delete(mapping)
    db.commit()
    return {"message": "Polygon mapping removed"}
