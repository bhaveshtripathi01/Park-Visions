"""Camera AI endpoints regression: sources, stream/status, polygon mapping, and core route safety."""

import os
import random
import string

import pytest
import requests


def _read_frontend_backend_url() -> str | None:
    env_path = "/app/frontend/.env"
    if not os.path.exists(env_path):
        return None

    with open(env_path, "r", encoding="utf-8") as fp:
        for line in fp:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            if key.strip() == "REACT_APP_BACKEND_URL":
                return value.strip().strip('"').strip("'")
    return None


BASE_URL = os.environ.get("REACT_APP_BACKEND_URL") or _read_frontend_backend_url()
if not BASE_URL:
    raise RuntimeError("REACT_APP_BACKEND_URL is missing")
BASE_URL = BASE_URL.rstrip("/")


@pytest.fixture(scope="session")
def api_client():
    session = requests.Session()
    session.headers.update({"Content-Type": "application/json"})
    return session


@pytest.fixture(scope="session")
def csrf_token(api_client):
    response = api_client.get(f"{BASE_URL}/api/login", timeout=20)
    assert response.status_code == 200
    token = api_client.cookies.get("csrf_token")
    assert token
    return token


@pytest.fixture(scope="session")
def identity(api_client, csrf_token):
    suffix = "".join(random.choices(string.ascii_lowercase + string.digits, k=7))
    email = f"camera_test_{suffix}@example.com"
    password = "TestPass123"
    payload = {
        "full_name": "Camera Test User",
        "email": email,
        "phone": "9876543210",
        "password": password,
        "confirm_password": password,
        "vehicle_number": f"CAM{suffix[:4].upper()}",
        "vehicle_type": "car",
    }
    response = api_client.post(
        f"{BASE_URL}/api/auth/register",
        json=payload,
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert response.status_code == 200
    return {"email": email, "password": password}


@pytest.fixture(scope="session")
def auth_client(api_client, csrf_token, identity):
    response = api_client.post(
        f"{BASE_URL}/api/auth/login",
        json={"email": identity["email"], "password": identity["password"]},
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert response.status_code == 200
    assert api_client.cookies.get("access_token")
    return api_client


@pytest.fixture()
def created_sources(auth_client, csrf_token):
    created = []
    yield created
    for source_id in created:
        auth_client.delete(
            f"{BASE_URL}/api/cameras/sources/{source_id}",
            headers={"X-CSRF-Token": csrf_token},
            timeout=20,
        )


def _create_source(client, csrf_token, name: str, source_type: str, stream_url=None, device_index=None):
    payload = {
        "name": name,
        "source_type": source_type,
        "stream_url": stream_url,
        "device_index": device_index,
    }
    return client.post(
        f"{BASE_URL}/api/cameras/sources",
        json=payload,
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )


def test_camera_slots_list_and_core_routes(auth_client):
    # Camera slots + existing route stability checks
    slots_resp = auth_client.get(f"{BASE_URL}/api/cameras/slots", timeout=20)
    assert slots_resp.status_code == 200
    slots_data = slots_resp.json()
    assert isinstance(slots_data["slots"], list)
    assert len(slots_data["slots"]) > 0
    first_slot = slots_data["slots"][0]
    assert isinstance(first_slot["slot_code"], str)

    dashboard_page = auth_client.get(f"{BASE_URL}/api/dashboard", timeout=20)
    assert dashboard_page.status_code == 200
    bookings_page = auth_client.get(f"{BASE_URL}/api/my-bookings", timeout=20)
    assert bookings_page.status_code == 200
    profile_page = auth_client.get(f"{BASE_URL}/api/profile", timeout=20)
    assert profile_page.status_code == 200


def test_create_webcam_source_and_list(auth_client, csrf_token, created_sources):
    # Camera source create/list for webcam
    create_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_Webcam_Source",
        source_type="webcam",
        device_index=0,
    )
    assert create_resp.status_code == 200
    create_data = create_resp.json()["source"]
    assert create_data["source_type"] == "webcam"
    assert create_data["device_index"] == 0
    source_id = create_data["id"]
    created_sources.append(source_id)

    list_resp = auth_client.get(f"{BASE_URL}/api/cameras/sources", timeout=20)
    assert list_resp.status_code == 200
    found = [s for s in list_resp.json()["sources"] if s["id"] == source_id]
    assert len(found) == 1


def test_create_ip_source_and_list(auth_client, csrf_token, created_sources):
    # Camera source create/list for IP/URL
    create_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_IP_Source",
        source_type="ip",
        stream_url="http://example.com/fake.mjpeg",
    )
    assert create_resp.status_code == 200
    create_data = create_resp.json()["source"]
    assert create_data["source_type"] == "ip"
    assert create_data["stream_url"] == "http://example.com/fake.mjpeg"
    source_id = create_data["id"]
    created_sources.append(source_id)

    list_resp = auth_client.get(f"{BASE_URL}/api/cameras/sources", timeout=20)
    assert list_resp.status_code == 200
    found = [s for s in list_resp.json()["sources"] if s["id"] == source_id]
    assert len(found) == 1


def test_start_stop_status_and_stream(auth_client, csrf_token, created_sources):
    # Start/stop/status + stream endpoint MJPEG compatibility
    create_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_Stream_Source",
        source_type="webcam",
        device_index=0,
    )
    assert create_resp.status_code == 200
    source_id = create_resp.json()["source"]["id"]
    created_sources.append(source_id)

    start_resp = auth_client.post(
        f"{BASE_URL}/api/cameras/sources/{source_id}/start",
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert start_resp.status_code == 200
    assert start_resp.json()["source"]["is_active"] is True

    status_resp = auth_client.get(f"{BASE_URL}/api/cameras/sources/{source_id}/status", timeout=20)
    assert status_resp.status_code == 200
    status_data = status_resp.json()["status"]
    assert isinstance(status_data["running"], bool)
    assert isinstance(status_data["detections_count"], int)
    assert isinstance(status_data["fps"], (int, float))
    assert "model_loaded" in status_data

    stream_resp = auth_client.get(
        f"{BASE_URL}/api/cameras/sources/{source_id}/stream",
        stream=True,
        timeout=20,
    )
    assert stream_resp.status_code == 200
    assert "multipart/x-mixed-replace" in stream_resp.headers.get("content-type", "")
    first_chunk = next(stream_resp.iter_content(chunk_size=2048), b"")
    assert b"--frame" in first_chunk
    stream_resp.close()

    stop_resp = auth_client.post(
        f"{BASE_URL}/api/cameras/sources/{source_id}/stop",
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert stop_resp.status_code == 200
    assert stop_resp.json()["source"]["is_active"] is False


def test_polygon_save_list_delete(auth_client, csrf_token, created_sources):
    # Polygon mapping save/list/delete lifecycle
    source_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_Polygon_Source",
        source_type="webcam",
        device_index=0,
    )
    assert source_resp.status_code == 200
    source_id = source_resp.json()["source"]["id"]
    created_sources.append(source_id)

    slots_resp = auth_client.get(f"{BASE_URL}/api/cameras/slots", timeout=20)
    assert slots_resp.status_code == 200
    slot_id = slots_resp.json()["slots"][0]["id"]

    points = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.4], [0.1, 0.4]]
    save_resp = auth_client.post(
        f"{BASE_URL}/api/cameras/sources/{source_id}/polygons",
        json={"slot_id": slot_id, "points": points},
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert save_resp.status_code == 200
    assert "Polygon saved" in save_resp.json()["message"]

    list_resp = auth_client.get(f"{BASE_URL}/api/cameras/sources/{source_id}/polygons", timeout=20)
    assert list_resp.status_code == 200
    matching = [p for p in list_resp.json()["polygons"] if p["slot_id"] == slot_id]
    assert len(matching) == 1
    assert matching[0]["points"] == points

    delete_resp = auth_client.delete(
        f"{BASE_URL}/api/cameras/sources/{source_id}/polygons/{slot_id}",
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert delete_resp.status_code == 200

    list_after = auth_client.get(f"{BASE_URL}/api/cameras/sources/{source_id}/polygons", timeout=20)
    assert list_after.status_code == 200
    matching_after = [p for p in list_after.json()["polygons"] if p["slot_id"] == slot_id]
    assert len(matching_after) == 0


def test_polygon_validation_rejects_insufficient_points(auth_client, csrf_token, created_sources):
    # Polygon validation: minimum 3 points
    source_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_Polygon_Validation_1",
        source_type="webcam",
        device_index=0,
    )
    assert source_resp.status_code == 200
    source_id = source_resp.json()["source"]["id"]
    created_sources.append(source_id)

    slots_resp = auth_client.get(f"{BASE_URL}/api/cameras/slots", timeout=20)
    slot_id = slots_resp.json()["slots"][0]["id"]

    bad_resp = auth_client.post(
        f"{BASE_URL}/api/cameras/sources/{source_id}/polygons",
        json={"slot_id": slot_id, "points": [[0.1, 0.1], [0.2, 0.2]]},
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert bad_resp.status_code == 400
    assert "at least 3 points" in bad_resp.json()["detail"]


def test_polygon_validation_rejects_out_of_range_points(auth_client, csrf_token, created_sources):
    # Polygon validation: normalized coordinates [0..1]
    source_resp = _create_source(
        auth_client,
        csrf_token,
        name="TEST_Polygon_Validation_2",
        source_type="webcam",
        device_index=0,
    )
    assert source_resp.status_code == 200
    source_id = source_resp.json()["source"]["id"]
    created_sources.append(source_id)

    slots_resp = auth_client.get(f"{BASE_URL}/api/cameras/slots", timeout=20)
    slot_id = slots_resp.json()["slots"][0]["id"]

    bad_resp = auth_client.post(
        f"{BASE_URL}/api/cameras/sources/{source_id}/polygons",
        json={"slot_id": slot_id, "points": [[-0.1, 0.2], [0.5, 0.2], [0.4, 0.6]]},
        headers={"X-CSRF-Token": csrf_token},
        timeout=20,
    )
    assert bad_resp.status_code == 400
    assert "normalized between 0 and 1" in bad_resp.json()["detail"]
